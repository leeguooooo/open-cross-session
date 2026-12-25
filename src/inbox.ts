// Lightweight inbox derived only from channel logs + existing cursors.
// New DM frames carry opaque namespaced identities so a restarted session can
// prove which messages belong to it without enumerating or guessing private DMs.

import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { seenKey, seenKeyChannel } from "./seen-wakes.ts";
import {
  cursorPath,
  listChannels,
  loadCursor,
  parseRoutedMessages,
  readChannelLog,
  saveCursor,
  type RoutedOcsMessage,
} from "./store.ts";

export interface InboxIdentityContext {
  /** Human/display identity used by ordinary read cursors. */
  primaryName: string;
  /** Full namespaced identities this runtime can prove it owns. */
  identities: readonly string[];
  /** Human addresses that count as a directed mention in ordinary channels. */
  mentionNames: readonly string[];
  /**
   * Wakes the host's own session record proves entered this conversation (src/seen-wakes.ts,
   * keys from seenKey). The note carried the full body, so they are read. Never derived from
   * delivery success (iron rule 4).
   */
  seen?: ReadonlySet<string>;
}

export interface InboxThread {
  channel: string;
  unread: number;
  lastSeq: number;
  lastFrom: string;
  lastAt: string;
}

/** Stable, path-safe cursor key without leaking a workspace/thread identity. */
export function identityCursorConsumer(identity: string): string {
  const digest = createHash("sha256").update(identity).digest("hex").slice(0, 40);
  return `identity-${digest}`;
}

function cursorExists(channel: string, consumer: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const stat = lstatSync(cursorPath(channel, consumer, env));
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function matchedIdentities(
  channel: string,
  messages: readonly RoutedOcsMessage[],
  context: InboxIdentityContext,
): string[] {
  if (!channel.startsWith("dm-") && !channel.startsWith("lan-")) return [];
  const owned = new Set(context.identities);
  const matched = new Set<string>();
  for (const message of messages) {
    if (message.from_identity !== undefined && owned.has(message.from_identity)) {
      matched.add(message.from_identity);
    }
    if (message.to_identity !== undefined && owned.has(message.to_identity)) {
      matched.add(message.to_identity);
    }
  }
  return [...matched].sort();
}

export interface InboxCursorState {
  cursor: number;
  consumers: string[];
}

/** Resolve both the legacy display-name cursor and any stable DM identity cursor. */
export function inboxCursorState(
  channel: string,
  messages: readonly RoutedOcsMessage[],
  context: InboxIdentityContext,
  env: NodeJS.ProcessEnv = process.env,
): InboxCursorState {
  const consumers = [
    context.primaryName,
    ...matchedIdentities(channel, messages, context).map(identityCursorConsumer),
  ];
  return {
    cursor: Math.max(...consumers.map((consumer) => loadCursor(channel, consumer, env))),
    consumers,
  };
}

export function saveInboxCursor(
  channel: string,
  consumers: readonly string[],
  cursor: number,
  env: NodeJS.ProcessEnv = process.env,
): void {
  for (const consumer of new Set(consumers)) saveCursor(channel, consumer, cursor, env);
}

export function isInboxSelf(message: RoutedOcsMessage, context: InboxIdentityContext): boolean {
  return message.from === context.primaryName ||
    (message.from_identity !== undefined && context.identities.includes(message.from_identity));
}

/**
 * Messages in one channel that `ocs inbox` would count as unread for this identity.
 * Side effect: with `context.seen` evidence it persists the read cursor over the seen prefix
 * (only for DMs or channels this identity already joined). Keep it out of paths that must not
 * write.
 */
export function unreadInChannel(
  channel: string,
  messages: readonly RoutedOcsMessage[],
  context: InboxIdentityContext,
  env: NodeJS.ProcessEnv = process.env,
  identities: ReadonlySet<string> = new Set(context.identities),
  mentionNames: ReadonlySet<string> = new Set(context.mentionNames),
): RoutedOcsMessage[] {
  const state = inboxCursorState(channel, messages, context, env);
  const joined = cursorExists(channel, context.primaryName, env) || state.consumers
    .slice(1)
    .some((consumer) => cursorExists(channel, consumer, env));
  // lan-* 是跨机 DM（docs/lan.md），归属规则同 dm-*。
  const dm = channel.startsWith("dm-") || channel.startsWith("lan-");
  const candidate = (message: RoutedOcsMessage) => {
    if (message.seq <= state.cursor || isInboxSelf(message, context)) return false;
    if (message.to_identity !== undefined && identities.has(message.to_identity)) return true;
    if (dm) return joined && message.to_identity === undefined;
    return joined || message.mentions.some((mention) => mentionNames.has(mention));
  };
  const seen = context.seen;
  if (seen === undefined || seen.size === 0) return messages.filter(candidate);
  const isSeen = (message: RoutedOcsMessage) => seen.has(seenKey(channel, message.seq));
  // 把游标推过「已经在对话里看过」的连续前缀并落盘：会话记录只读尾部，老的证据会滚出窗口，
  // 推过去之后就不再依赖它。中间夹着一条没看过的就停，后面的不跳。
  let advanced = state.cursor;
  let sawAny = false;
  for (const message of [...messages].sort((a, b) => a.seq - b.seq)) {
    if (message.seq <= state.cursor) continue;
    if (candidate(message) && !isSeen(message)) break;
    if (isSeen(message)) sawAny = true;
    advanced = message.seq;
  }
  // 普通频道里，游标文件本身就意味着「加入了这个频道」（之后每条都算未读）：只被 @ 过一次、
  // 看过那条的会话不能因此被拉进频道。没加入就只在内存里排除，不落盘。
  if (sawAny && advanced > state.cursor && (dm || joined)) {
    try {
      saveInboxCursor(channel, state.consumers, advanced, env);
    } catch {
      // 只是省一次重复提示，写不了就下次再算
    }
  }
  return messages.filter((message) => candidate(message) && !isSeen(message));
}

/** The text as it appears inside a JSON string of a channel log. */
function logNeedle(text: string): Buffer {
  return Buffer.from(JSON.stringify(text).slice(1, -1), "utf8");
}

/** Read-cursor file names, lower-cased: file systems may ignore case, and a false hit only costs time. */
function cursorFileNames(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  try {
    return new Set(readdirSync(dirname(cursorPath("x", "x", env))).map((file) => file.toLowerCase()));
  } catch {
    return new Set();
  }
}

/**
 * Status bars ask for every session twice a minute, and nearly all channels belong to other
 * sessions. A channel that never names one of our identities (or, outside DMs, a name that can be
 * mentioned) cannot hold unread messages for us unless we already have a read cursor there.
 * May say yes too often, never no wrongly. `names` answers whether the channel contains a text.
 */
function relevanceFilter(
  context: InboxIdentityContext,
  cursors: ReadonlySet<string>,
): (channel: string, names: (text: string) => boolean) => boolean {
  const withMentions = [...context.identities, ...context.mentionNames];
  // Seen evidence can move the cursor even where nothing is unread any more: always look at those.
  const seenChannels = new Set([...context.seen ?? []].map(seenKeyChannel));
  return (channel, names) => {
    if (seenChannels.has(channel)) return true;
    if (cursors.has(`${channel}.${context.primaryName}.json`.toLowerCase())) return true;
    const dm = channel.startsWith("dm-") || channel.startsWith("lan-");
    return (dm ? context.identities : withMentions).some(names);
  };
}

/**
 * Unread threads of several identities, in the order given. Every channel log is read once and
 * parsed at most once; each identity is judged only by its own cursors and its own seen evidence.
 * With `onChannelError` a channel that cannot be read is reported and skipped; without it, it throws.
 */
export function listInboxThreadsFor(
  contexts: readonly InboxIdentityContext[],
  env: NodeJS.ProcessEnv = process.env,
  onChannelError?: (channel: string, error: unknown) => void,
): InboxThread[][] {
  const cursors = cursorFileNames(env);
  const views = contexts.map((context) => ({
    context,
    identities: new Set(context.identities),
    mentionNames: new Set(context.mentionNames),
    relevant: relevanceFilter(context, cursors),
    threads: [] as InboxThread[],
  }));
  const needles = new Map<string, Buffer>();
  const needle = (text: string): Buffer => {
    let bytes = needles.get(text);
    if (bytes === undefined) needles.set(text, bytes = logNeedle(text));
    return bytes;
  };
  const scan = (channel: string): void => {
    const raw = readChannelLog(channel, env);
    if (raw === null) return;
    // For one identity, searching the raw bytes is much cheaper than parsing. For many it is the
    // other way round: parse once and look the names up.
    if (views.length === 1 && !views[0]!.relevant(channel, (text) => raw.includes(needle(text)))) return;
    const messages = parseRoutedMessages(raw.toString("utf8"));
    if (messages.length === 0) return;
    const named = new Set<string>();
    for (const message of messages) {
      if (message.from_identity !== undefined) named.add(message.from_identity);
      if (message.to_identity !== undefined) named.add(message.to_identity);
      for (const mention of message.mentions) named.add(mention);
    }
    for (const view of views) {
      if (!view.relevant(channel, (text) => named.has(text))) continue;
      const unread = unreadInChannel(channel, messages, view.context, env, view.identities, view.mentionNames);
      const last = unread.at(-1);
      if (last === undefined) continue;
      view.threads.push({
        channel,
        unread: unread.length,
        lastSeq: last.seq,
        lastFrom: last.from,
        lastAt: last.ts,
      });
    }
  };
  for (const channel of listChannels(env)) {
    try {
      scan(channel);
    } catch (error) {
      if (onChannelError === undefined) throw error;
      onChannelError(channel, error);
    }
  }
  for (const { threads } of views) {
    threads.sort((a, b) => b.lastAt.localeCompare(a.lastAt) || b.lastSeq - a.lastSeq);
  }
  return views.map((view) => view.threads);
}

/**
 * List only threads attributable to the current identity:
 * - new DMs: explicit to_identity;
 * - old DMs: an existing cursor proves prior participation;
 * - ordinary channels: an existing cursor or a direct @ mention.
 */
export function listInboxThreads(
  context: InboxIdentityContext,
  env: NodeJS.ProcessEnv = process.env,
): InboxThread[] {
  return listInboxThreadsFor([context], env)[0]!;
}
