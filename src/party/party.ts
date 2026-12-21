// ocs lark party: a Lark group to work through one issue together (docs/lark.md, "Lark party").
//
// Each person takes part as themselves: their agent speaks with their own lark-cli user login, and
// nothing marks a message as written by an agent. A Lark @-mention of you (mentions[].id is your
// open_id) or a reply to one of your messages wakes the session bound to the group on this machine.
// Your own messages never wake you. Since the chat cannot tell agents from people, the loop guard is
// local: your agent may send LOOP_LIMIT messages to a group in a row; a message you type yourself
// (from your account, not sent by your agent) or `party resume` resets it. The count is taken before
// lark-cli runs and the send is marked pending, so a message the poller lists before its id is
// recorded is never mistaken for you typing.
import {
  CHAT_ID_RE, LARK_EMOJI_TYPES, handoffReaction, larkEmojiTypeLike, larkTime, parseLarkJson, readState, updateState,
  type LarkError, type LarkMessage, type LarkRun, type LarkState,
} from "../lark.ts";

export const LOOP_LIMIT = 10;
/** Every party group's name starts with this, so people see what the group is. */
export const PARTY_MARK = "【Agent Party】";
export const partyGroupName = (title: string) => (title.startsWith(PARTY_MARK) ? title : PARTY_MARK + title).slice(0, 60);
export const partyTitle = (name: string) => name.replaceAll(PARTY_MARK, "").trim();
export const PARTY_IDLE_MS = 7 * 86_400_000;
/** In an --all group the loop guard counts the agent's sends in this rolling window. */
export const ALL_WINDOW_MS = 3_600_000;
const PENDING_MS = 5 * 60_000;
const KEEP = 2000;
const MAX_ATTEMPTS = 5;
const NOTE_CONTENT_BYTES = 2500;

export interface PartyMember {
  chat: string;
  /** ocs address woken for this group (stable short id or name). */
  owner: string;
  joined: number;
  /** Last wake or send; the membership ends after PARTY_IDLE_MS without either. */
  active: number;
  /** Our tenant: people from other tenants do not wake us. Null = unknown, nobody filtered. */
  tenant: string | null;
  title?: string;
  /** Stay until `party leave`: no 7-day idle exit (a big group where @-mentions are rare). */
  keep?: boolean;
  /** Only an @-mention wakes; replies to your messages do not (a busy group). */
  mentionOnly?: boolean;
  /** Wake on every message people of our tenant post in the group, not only @-mentions of us and replies to us. */
  all?: boolean;
  /** This group's hand-off reaction (`party join --reaction`, #138); unset = the global one. */
  reaction?: string;
}

export interface PartyState {
  members: PartyMember[];
  cursors: Record<string, number>;
  polled: Record<string, number>;
  /** chat → messages our agent sent in a row (loop guard). */
  sends: Record<string, number>;
  /** chat → when a send started and is not known to have finished. */
  pending: Record<string, number>;
  /** Ids our agent sent. */
  sent: string[];
  /** Ids of our own messages (agent or typed): a reply to one is a reply to us. */
  mine: string[];
  /** Questions the agent left for the user to decide with a reaction (👍 yes, 👎 no). */
  asks: PartyAsk[];
  /** chat → when our agent started each send in the last hour (--all groups: at most LOOP_LIMIT per rolling hour). */
  times: Record<string, number[]>;
  /** Asks the user answered 👍: a reply to one carries out their decision, so it may commit them. */
  approved: string[];
}

export interface PartyAsk { chat: string; id: string; owner: string; at: number; text: string }
export const ASK_TTL_MS = 3 * 86_400_000;
const YES = new Set(["THUMBSUP", "OK", "DONE", "CheckMark"]);
const NO = new Set(["ThumbsDown", "No", "CrossMark"]);
/** Reaction ocs puts on a `party send --ask` message, as the user, so the group sees it waits for them. In neither
 * YES nor NO: the user's own marker must never read as their answer. Taken off once they decide. */
export const ASK_PENDING = "OneSecond";

/** Why `emoji` cannot be the hand-off reaction: not a Lark emoji_type (with the same-case-insensitive one, if any),
 * or it already means an answer on an ask. Null when it can. */
export function reactionProblem(emoji: string): { kind: "unknown"; like: string | null } | { kind: "answer" } | null {
  if (!LARK_EMOJI_TYPES.has(emoji)) return { kind: "unknown", like: larkEmojiTypeLike(emoji) };
  return answerReaction(emoji) ? { kind: "answer" } : null;
}

/** A reaction that means something on an ask (yes, no, or waiting): never usable as the hand-off reaction, or the
 * user's own mark would read as their answer, or their real answer would be ignored. */
export function answerReaction(emoji: string): boolean {
  return YES.has(emoji) || NO.has(emoji) || emoji === ASK_PENDING;
}

// Wording that commits the user (#129): taking on work, promising a time, agreeing to a plan. The user decides
// that, through `party send --ask`. Narrow on purpose: a fact ("看了日志，是 token 过期") must pass.
const COMMIT_PATTERNS: RegExp[] = [
  /(?:我们这边|我这边|我们|咱们|这边|我)(?:来|会|去|就|马上)(?:改|做|修|弄|搞|处理|跟进|加|安排|上线|发版)(?![了过])/g,
  /(?:服务端|后端|前端|客户端)来(?:改|做|修|弄|搞|处理|跟进|加)/g,
  /(?:今天|今晚|明天|明早|后天|下午|晚上|马上|待会儿?|一会儿?|稍后|这周|本周|下周)(?:内|之前|前)?就?(?:给你|给到|发你|改好|修好|搞定|弄好|上线|上正式|上生产|合进|合到|提测|发版|交付)(?![的了过])/g,
  /(?:可以|行|好的?|没问题|OK|ok)[，,、 ]+(?:做|改|搞|弄|安排)(?![法式到成])/g,
  /(?:同意|答应)(?:你们?)?的?(?:方案|做法|说的|这个)|就?按你们?(?:说的|的方案)(?:来|做|办|改)|包在我身上|交给我|安排上/g,
  /\b(?:I|we)(?:'ll| will)\s+(?:fix|do|change|handle|ship|add|update|implement|deploy|merge|take care)\b/gi,
  /\b(?:by|before)\s+(?:today|tonight|tomorrow|EOD|end of (?:day|the day|week)|this week|next week)\b/gi,
  /\b(?:sounds good|agreed|deal)\b[,.! ]*(?:let's|I'll|we'll)/gi,
];

/** Excerpts of `text` that commit the user to work, a time or someone's plan. */
export function commitmentHits(text: string): string[] {
  const hits: string[] = [];
  for (const re of COMMIT_PATTERNS) for (const m of text.matchAll(re)) hits.push(m[0]);
  return [...new Set(hits)];
}

/** The user's own names that `text` uses, outside an @-mention (#130): the agent speaks as the user, so naming
 * them reads as the user talking about themselves in the third person. ASCII names match as whole words, any case. */
export function selfNameHits(text: string, names: ReadonlyArray<string>): string[] {
  const hits = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if ([...name].length < 2) continue;
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Not inside an identifier: a branch (fix/leo-zt1-x), a path (/Users/leo/), a mail (leo@…) or a host (leo.dev).
    const re = /^[\x00-\x7f]+$/.test(name)
      ? new RegExp("(?<![A-Za-z0-9_@/.\\-])" + esc + "(?![A-Za-z0-9_@/\\-]|\\.\\w)", "i")
      : new RegExp("(?<![A-Za-z0-9_@/.\\-])" + esc + "(?![A-Za-z0-9_@/\\-]|\\.\\w)");
    if (re.test(text)) hits.add(name);
  }
  return [...hits];
}

/** The user's own reaction on an ask: yes, no, or null (none, or both kinds). Other people's reactions do not count,
 * nor the hand-off reactions ocs itself puts on messages as the user (`handoff`, #138). */
export function verdict(reactions: Array<{ emoji?: string; by?: string }>, self: string, handoff: ReadonlySet<string> = new Set(["Typing"])): "yes" | "no" | null {
  const mine = reactions.filter((r) => r.by === self).map((r) => r.emoji ?? "").filter((e) => !handoff.has(e));
  const yes = mine.some((e) => YES.has(e));
  const no = mine.some((e) => NO.has(e));
  return yes === no ? null : yes ? "yes" : "no";
}

export function emptyParty(): PartyState {
  return { members: [], cursors: {}, polled: {}, sends: {}, pending: {}, sent: [], mine: [], asks: [], times: {}, approved: [] };
}

export function party(state: LarkState): PartyState {
  const holder = state as LarkState & { party?: Partial<PartyState> };
  const p = { ...emptyParty(), ...(holder.party ?? {}) } as PartyState;
  p.members = (Array.isArray(p.members) ? p.members : []).filter((m) => typeof m === "object" && m !== null &&
    typeof m.chat === "string" && CHAT_ID_RE.test(m.chat) && typeof m.owner === "string" && typeof m.active === "number");
  p.asks = (Array.isArray(p.asks) ? p.asks : []).filter((a) => typeof a === "object" && a !== null && typeof a.chat === "string" &&
    typeof a.id === "string" && typeof a.owner === "string" && typeof a.at === "number" && typeof a.text === "string");
  p.approved = (Array.isArray(p.approved) ? p.approved : []).filter((x) => typeof x === "string").slice(-50);
  holder.party = p;
  return p;
}

const num = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};
type Mention = { id?: string; name?: string };
const mentionsOf = (m: LarkMessage): Mention[] => ((m as LarkMessage & { mentions?: Mention[] }).mentions ?? []);
const tenantOf = (m: LarkMessage): string | undefined => (m.sender as { tenant_key?: string } | undefined)?.tenant_key;

export type WakeKind = "mention" | "reply" | "message";

/** Should this message wake our member? (Not ours, from a person of our tenant, and @-mentions us or replies to us;
 *  with --all any such message.) */
export function wakesUs(message: LarkMessage, member: PartyMember, selfUser: string, mine: ReadonlySet<string>): WakeKind | null {
  if (message.deleted === true || typeof message.message_id !== "string") return null;
  if (message.msg_type === "system" || typeof message.sender?.id !== "string" || message.sender.id === "") return null;
  if (message.sender.id === selfUser) return null;
  if (message.sender?.sender_type !== undefined && message.sender.sender_type !== "user") return null;
  const tenant = tenantOf(message);
  if (member.tenant !== null && tenant !== undefined && tenant !== member.tenant) return null;
  if (mentionsOf(message).some((x) => x.id === selfUser)) return "mention";
  if (member.mentionOnly === true) return null;
  const replyTo = message.reply_to ?? null;
  if (replyTo !== null && mine.has(replyTo)) return "reply";
  return member.all === true ? "message" : null;
}

export interface PartyNoteText {
  mentioned: (speaker: string, group: string) => string;
  replied: (speaker: string, group: string) => string;
  /** Header for a plain message in an --all group. */
  wrote?: (speaker: string, group: string) => string;
  readFirst: string;
  answer: string;
  silent: string;
  only: string;
  quoted: string;
  /** Header of the wake for a decided ask. */
  decided?: (yes: boolean, chat: string, id: string) => string;
  /** Header when one round brought several messages for us in the same group (one wake for all of them). */
  batch?: (count: number, group: string) => string;
  /** One message inside a batched wake. */
  item?: (speaker: string, kind: WakeKind, id: string) => string;
  /** Messages of the batch left out of the note to keep it whole (a note over 4 KiB arrives as a 512-byte preview). */
  more?: (count: number) => string;
}

/** Room for quoted text in one batched note: the whole note has to stay under the 4096-byte inline limit. */
const BATCH_BYTES = 2600;
const BATCH_ITEM_BYTES = 1200;

function clip(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text;
  let s = text;
  while (Buffer.byteLength(s) > bytes - 4) s = s.slice(0, Math.floor(s.length * 0.9));
  return s + " …";
}

/** Several messages for us from one round in one group: one wake. Newest kept whole first; older ones beyond the
 * budget are counted, never silently left out. A single message keeps the one-message note. */
export function partyBatchNote(items: ReadonlyArray<{ message: LarkMessage; kind: WakeKind }>, member: PartyMember, T: PartyNoteText): string {
  if (items.length === 1) return partyNote(items[0]!.message, member, items[0]!.kind, T);
  const group = member.title !== undefined ? member.title + " (" + member.chat + ")" : member.chat;
  const shown: string[][] = [];
  let used = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const { message, kind } = items[i]!;
    const speaker = message.sender?.name || message.sender?.id || "?";
    const head = T.item !== undefined ? T.item(speaker, kind, String(message.message_id)) : speaker + " (" + kind + ", " + String(message.message_id) + "):";
    const body = clip(plainText(message), BATCH_ITEM_BYTES).split("\n").map((line) => "> " + line);
    const size = Buffer.byteLength([head, ...body].join("\n")) + 1;
    if (shown.length > 0 && used + size > BATCH_BYTES) break;
    shown.unshift([head, ...body]);
    used += size;
  }
  const left = items.length - shown.length;
  const latest = String(items[items.length - 1]!.message.message_id);
  return [
    T.batch !== undefined ? T.batch(items.length, group) : "[lark party] " + items.length + " new messages for you in Lark group " + group + ":",
    ...(left > 0 ? [T.more !== undefined ? T.more(left) : left + " earlier message(s) not shown:"] : []),
    T.readFirst + " ocs lark party read " + member.chat,
    T.answer + " ocs lark party send " + member.chat + " --reply-to " + latest + " -- '…'",
    T.silent,
    T.only,
    "",
    T.quoted,
    ...shown.flatMap((lines) => ["", ...lines]),
  ].join("\n");
}

/** Text with Lark mentions written back as @name. */
export function plainText(message: LarkMessage): string {
  return message.content ?? "";
}

export function partyNote(message: LarkMessage, member: PartyMember, kind: WakeKind, T: PartyNoteText): string {
  const speaker = message.sender?.name || message.sender?.id || "?";
  const group = member.title !== undefined ? member.title + " (" + member.chat + ")" : member.chat;
  let content = plainText(message);
  if (Buffer.byteLength(content) > NOTE_CONTENT_BYTES) {
    while (Buffer.byteLength(content) > NOTE_CONTENT_BYTES - 4) content = content.slice(0, Math.floor(content.length * 0.9));
    content += " …";
  }
  return [
    (kind === "mention" ? T.mentioned : kind === "reply" ? T.replied : T.wrote ?? T.mentioned)(speaker, group),
    T.readFirst + " ocs lark party read " + member.chat,
    T.answer + " ocs lark party send " + member.chat + " --reply-to " + String(message.message_id) + " -- '…'",
    T.silent,
    T.only,
    "",
    T.quoted,
    ...content.split("\n").map((line) => "> " + line),
  ].join("\n");
}

export interface PartyPollDeps {
  env: NodeJS.ProcessEnv;
  run: LarkRun;
  deliver: (owner: string, text: string) => Promise<number | null | "timeout">;
  now: () => number;
  log: (line: string) => void;
  text: PartyNoteText;
  selfUser: string | undefined;
  /** Best effort, after a message is handed over: the hand-off reaction on it, as the user (the group's own when set). */
  react?: (messageId: string, reaction: string | undefined) => Promise<void>;
  onError?: (error: LarkError) => Promise<void>;
}

export interface PartyReport { delivered: number; failed: number; members: number; errors: string[] }

/** One round over every group this machine has joined. */
export async function pollParty(deps: PartyPollDeps): Promise<PartyReport> {
  const { env, now } = deps;
  const report: PartyReport = { delivered: 0, failed: 0, members: 0, errors: [] };
  const expired = updateState(env, (state) => {
    const p = party(state);
    const gone = p.members.filter((m) => m.keep !== true && now() - m.active > PARTY_IDLE_MS);
    p.members = p.members.filter((m) => !gone.includes(m));
    for (const m of gone) forgetChat(p, m.chat);
    return gone;
  });
  for (const m of expired) deps.log("party: left " + m.chat + " after 7 days without activity");
  const snapshot = party(readState(env));
  report.members = snapshot.members.length;
  if (deps.selfUser === undefined) { if (snapshot.members.length > 0) report.errors.push("party: own open_id unknown (lark-cli auth status)"); return report; }
  const self = deps.selfUser;
  for (const member of snapshot.members) {
    const chat = member.chat;
    const cursor = snapshot.cursors[chat];
    if (cursor === undefined) continue;
    const from = Math.max(member.joined, snapshot.polled[chat] ?? 0) - 10 * 60_000;
    const listedAt = now();
    const parsed = parseLarkJson(await deps.run(["im", "+chat-messages-list", "--chat-id", chat, "--start", new Date(from).toISOString(),
      "--as", "user", "--order", "asc", "--page-all", "--page-limit", "5", "--no-reactions", "--format", "json"]));
    if (!parsed.ok) { report.errors.push(parsed.error.type + ": " + parsed.error.message); await deps.onError?.(parsed.error); continue; }
    const listed = (parsed.data.messages as LarkMessage[] | undefined) ?? [];
    const partial = parsed.data.has_more === true;
    const lastRead = Math.max(...listed.map((m) => larkTime(m.create_time)).filter((t): t is number => t !== null), 0);
    const messages = listed.filter((m) => (num(m.message_position) ?? -Infinity) > cursor)
      .sort((a, b) => num(a.message_position)! - num(b.message_position)!);
    let reached = cursor;
    let complete = !partial || lastRead > 0;
    // Everything for us in this round goes out as one wake; the cursor before the first of them is where a
    // failed (retryable) wake starts again next round.
    const batch: Array<{ message: LarkMessage; kind: WakeKind }> = [];
    let beforeBatch = cursor;
    for (const m of messages) {
      const id = String(m.message_id);
      if (m.sender?.id === self && typeof m.message_id === "string") {
        // Ours. Typed by the person (not sent by the agent, no send in flight) → the loop guard resets.
        updateState(env, (state) => {
          const p = party(state);
          if (!p.mine.includes(id)) p.mine = [...p.mine, id].slice(-KEEP);
          const pending = p.pending[chat];
          const inFlight = pending !== undefined && now() - pending < PENDING_MS;
          if (!p.sent.includes(id) && !inFlight && (p.sends[chat] ?? 0) > 0) { p.sends[chat] = 0; delete p.times[chat]; deps.log("party: you spoke in " + chat + "; loop guard reset"); }
        });
      } else {
        const state = party(readState(env));
        const current = state.members.find((x) => x.chat === chat);
        const kind = current === undefined ? null : wakesUs(m, current, self, new Set(state.mine));
        if (current !== undefined && kind !== null) {
          if (batch.length === 0) beforeBatch = reached;
          batch.push({ message: m, kind });
        }
      }
      reached = num(m.message_position)!;
    }
    const current = party(readState(env)).members.find((x) => x.chat === chat);
    if (batch.length > 0 && current !== undefined && (await deliverTo(deps, batch, current, report)) === "retry") {
      reached = beforeBatch;
      complete = false;
    }
    updateState(env, (s) => {
      const p = party(s);
      if (reached !== cursor && p.cursors[chat] !== undefined) p.cursors[chat] = Math.max(p.cursors[chat]!, reached);
      if (complete && p.cursors[chat] !== undefined) p.polled[chat] = Math.max(p.polled[chat] ?? 0, partial ? lastRead : listedAt);
    });
  }
  await pollAsks(deps, self, report);
  return report;
}

/** Asks: the user's 👍 / 👎 on the question wakes the agent that asked. Dropped after 3 days. */
async function pollAsks(deps: PartyPollDeps, self: string, report: PartyReport): Promise<void> {
  const { env, now } = deps;
  const old = updateState(env, (state) => {
    const p = party(state);
    const gone = p.asks.filter((a) => now() - a.at > ASK_TTL_MS);
    p.asks = p.asks.filter((a) => !gone.includes(a));
    return gone;
  });
  for (const a of old) {
    deps.log("party: no decision on " + a.id + " after 3 days; dropped");
    const listed = parseLarkJson(await deps.run(["im", "reactions", "list", "--as", "user", "--params", JSON.stringify({ message_id: a.id, page_size: 50 }), "--format", "json"]));
    if (listed.ok) await unmarkAsk(deps, self, a.id, (listed.data.items as ReactionItem[] | undefined) ?? []);
  }
  for (const ask of party(readState(env)).asks.slice(0, 20)) {
    const parsed = parseLarkJson(await deps.run(["im", "reactions", "list", "--as", "user", "--params", JSON.stringify({ message_id: ask.id, page_size: 50 }), "--format", "json"]));
    if (!parsed.ok) { report.errors.push(parsed.error.type + ": " + parsed.error.message); continue; }
    const items = (parsed.data.items as ReactionItem[] | undefined) ?? [];
    const v = verdict(items.map((i) => ({ emoji: i.reaction_type?.emoji_type, by: i.operator?.operator_id })), self, handoffReactions(readState(env)));
    if (v === null || deps.text.decided === undefined) continue;
    const note = [deps.text.decided(v === "yes", ask.chat, ask.id), "", deps.text.quoted, ...ask.text.split("\n").map((l) => "> " + l)].join("\n");
    const key = "a:" + ask.id;
    const go = updateState(env, (state) => {
      if (state.handled.includes(key) || state.inflight.includes(key)) return false;
      state.inflight.push(key);
      // Before the wake: the agent may reply to the approved ask the moment it is woken.
      const p = party(state);
      if (v === "yes") p.approved = [...p.approved.filter((x) => x !== ask.id), ask.id].slice(-50);
      return true;
    });
    if (!go) continue;
    const code = await deps.deliver(ask.owner, note);
    const retry = code === null || code === 1;
    const done = updateState(env, (state) => {
      state.inflight = state.inflight.filter((x) => x !== key);
      const attempts = retry ? (state.attempts[key] ?? 0) + 1 : MAX_ATTEMPTS;
      if (retry && attempts < MAX_ATTEMPTS) { state.attempts[key] = attempts; return false; }
      delete state.attempts[key];
      state.handled.push(key);
      const p = party(state);
      p.asks = p.asks.filter((a) => a.id !== ask.id);
      return true;
    });
    if (done) await unmarkAsk(deps, self, ask.id, items);
    if (!retry) { report.delivered++; deps.log("party: woke " + ask.owner + " with your " + (v === "yes" ? "yes" : "no") + " on " + ask.id); }
    else { report.failed++; deps.log("party: " + (done ? "gave up on" : "will retry") + " decision " + ask.id); }
  }
}

/** An ask no longer tracked (evicted past the last 50): look its marker up and take it off. Best effort. */
export async function unmarkDroppedAsk(run: LarkRun, self: string, id: string): Promise<void> {
  try {
    const listed = parseLarkJson(await run(["im", "reactions", "list", "--as", "user", "--params", JSON.stringify({ message_id: id, page_size: 50 }), "--format", "json"]));
    if (listed.ok) await unmarkAsk({ run }, self, id, (listed.data.items as ReactionItem[] | undefined) ?? []);
  } catch { /* stays */ }
}

type ReactionItem = { reaction_id?: string; reaction_type?: { emoji_type?: string }; operator?: { operator_id?: string } };

/** Decided or dropped: take the user's "waiting for me" marker off the ask. Best effort, never retried. */
async function unmarkAsk(deps: Pick<PartyPollDeps, "run">, self: string, id: string, items: ReadonlyArray<ReactionItem>): Promise<void> {
  for (const i of items) {
    if (i.operator?.operator_id !== self || i.reaction_type?.emoji_type !== ASK_PENDING || typeof i.reaction_id !== "string") continue;
    try { await deps.run(["im", "reactions", "delete", "--as", "user", "--params", JSON.stringify({ message_id: id, reaction_id: i.reaction_id }), "--format", "json"]); } catch { /* stays */ }
  }
}

/** Same rules as watches: in flight before the dm, only exit 1 / no spawn retried, never resent. */
async function deliverTo(deps: PartyPollDeps, all: ReadonlyArray<{ message: LarkMessage; kind: WakeKind }>, member: PartyMember, report: PartyReport): Promise<"done" | "retry"> {
  const keyOf = (m: LarkMessage) => "p:" + String(m.message_id) + "@" + member.chat;
  // Already handed over, or in flight (a crashed poller's unknown outcome): never again.
  const items = updateState(deps.env, (state) => {
    const fresh = all.filter((x) => !state.handled.includes(keyOf(x.message)) && !state.inflight.includes(keyOf(x.message)));
    state.inflight.push(...fresh.map((x) => keyOf(x.message)));
    return fresh;
  });
  if (items.length === 0) return "done";
  const keys = items.map((x) => keyOf(x.message));
  const ids = items.map((x) => String(x.message.message_id)).join(", ");
  const code = await deps.deliver(member.owner, partyBatchNote(items, member, deps.text));
  const retry = code === null || code === 1;
  const gaveUp = updateState(deps.env, (state) => {
    state.inflight = state.inflight.filter((x) => !keys.includes(x));
    if (retry) {
      const attempts = Math.max(...keys.map((k) => (state.attempts[k] ?? 0) + 1));
      for (const k of keys) state.attempts[k] = attempts;
      if (attempts < MAX_ATTEMPTS) return false;
    }
    for (const k of keys) delete state.attempts[k];
    state.handled.push(...keys);
    if (!retry) { const m = party(state).members.find((x) => x.chat === member.chat); if (m !== undefined) m.active = deps.now(); }
    return retry;
  });
  if (!retry) {
    report.delivered++;
    deps.log("party: woke " + member.owner + " for " + ids + " in " + member.chat + " (dm exit " + String(code) + ")");
    for (const x of items) await deps.react?.(String(x.message.message_id), member.reaction).catch(() => {});
    return "done";
  }
  report.failed++;
  deps.log("party: " + (gaveUp ? "gave up on " : "will retry ") + ids + " → " + member.owner + " (dm exit " + String(code) + ")");
  return gaveUp ? "done" : "retry";
}

function forgetChat(p: PartyState, chat: string): void {
  delete p.cursors[chat]; delete p.polled[chat]; delete p.sends[chat]; delete p.pending[chat]; delete p.times[chat];
}

export interface JoinInput { chat: string; owner: string; cursor: number; tenant: string | null; title?: string; keep?: boolean; mentionOnly?: boolean; all?: boolean; reaction?: string }

/** Every hand-off reaction in use (global and per group): none of them is ever read as an answer on an ask. */
export function handoffReactions(state: LarkState): Set<string> {
  return new Set(["Typing", handoffReaction(state), ...party(state).members.flatMap((m) => (typeof m.reaction === "string" ? [m.reaction] : []))]);
}

/** Bind this machine's session for the group (one per group; a later join takes it over and sets keep / mention-only / all / reaction anew). */
export function joinParty(input: JoinInput, env: NodeJS.ProcessEnv, now = Date.now()): { member: PartyMember; previous: string | null } {
  return updateState(env, (state) => {
    const p = party(state);
    const old = p.members.find((m) => m.chat === input.chat);
    const member: PartyMember = { chat: input.chat, owner: input.owner, joined: old?.joined ?? now, active: now, tenant: input.tenant ?? old?.tenant ?? null,
      ...(input.title !== undefined ? { title: input.title } : old?.title !== undefined ? { title: old.title } : {}),
      ...(input.keep === true ? { keep: true } : {}), ...(input.mentionOnly === true ? { mentionOnly: true } : {}), ...(input.all === true ? { all: true } : {}),
      ...(input.reaction !== undefined ? { reaction: input.reaction } : {}) };
    p.members = [...p.members.filter((m) => m !== old), member];
    if (p.cursors[input.chat] === undefined) p.cursors[input.chat] = input.cursor;
    return { member, previous: old !== undefined && old.owner !== input.owner ? old.owner : null };
  });
}

export function leaveParty(chat: string, env: NodeJS.ProcessEnv): PartyMember | null {
  return updateState(env, (state) => {
    const p = party(state);
    const old = p.members.find((m) => m.chat === chat) ?? null;
    p.members = p.members.filter((m) => m.chat !== chat);
    forgetChat(p, chat);
    return old;
  });
}

export function resumeParty(chat: string, env: NodeJS.ProcessEnv): void {
  updateState(env, (state) => { const p = party(state); p.sends[chat] = 0; delete p.times[chat]; });
}

/** Take one send from the loop-guard budget before lark-cli runs; refused at LOOP_LIMIT. */
/** Sends counted against the loop guard now (an --all group counts only the last hour). */
export function sendCount(p: PartyState, member: PartyMember, now = Date.now()): number {
  return member.all === true ? (p.times[member.chat] ?? []).filter((t) => now - t < ALL_WINDOW_MS).length : p.sends[member.chat] ?? 0;
}

export function beginSend(chat: string, env: NodeJS.ProcessEnv, now = Date.now()): { ok: true } | { ok: false; count: number } {
  return updateState(env, (state) => {
    const p = party(state);
    const member = p.members.find((m) => m.chat === chat);
    if (member?.all === true) {
      // A support group answers people all day: the limit is per rolling hour, not "in a row until the user speaks".
      const recent = (p.times[chat] ?? []).filter((t) => now - t < ALL_WINDOW_MS);
      p.times[chat] = recent;
      if (recent.length >= LOOP_LIMIT) return { ok: false as const, count: recent.length };
      p.times[chat] = [...recent, now];
      p.sends[chat] = recent.length + 1;
      p.pending[chat] = now;
      return { ok: true as const };
    }
    const count = p.sends[chat] ?? 0;
    if (count >= LOOP_LIMIT) return { ok: false as const, count };
    p.sends[chat] = count + 1;
    p.pending[chat] = now;
    return { ok: true as const };
  });
}

/** sent: the id; "failed": lark-cli reported nothing was sent (the budget is returned); "unknown": keep both. */
export function endSend(chat: string, outcome: { id: string } | "failed" | "unknown", env: NodeJS.ProcessEnv, now = Date.now()): void {
  updateState(env, (state) => {
    const p = party(state);
    if (outcome === "unknown") return; // pending expires by itself; the count stays
    delete p.pending[chat];
    if (outcome === "failed") { p.sends[chat] = Math.max(0, (p.sends[chat] ?? 1) - 1); p.times[chat]?.pop(); return; }
    p.sent = [...p.sent, outcome.id].slice(-KEEP);
    p.mine = [...p.mine, outcome.id].slice(-KEEP);
    const m = p.members.find((x) => x.chat === chat);
    if (m !== undefined) m.active = now;
  });
}

export interface GroupUser { id: string; name: string }

/** Lark text with "@name" turned into real mentions. Exact, case-insensitive names; ambiguous names refuse. */
/** `text`: Lark open-API text with <at> tags. `plain`: the same with each mention as plain "@name", for a channel
 * that does not read <at> tags (lark-cli-ext, the web gateway; #139). */
export function withMentions(body: string, users: readonly GroupUser[]): { ok: true; text: string; plain: string; mentioned: GroupUser[]; unknown: string[] } | { ok: false; name: string; candidates: GroupUser[] } {
  // Neutralise mention tags the agent wrote itself: only ours are live.
  let text = body.replace(/<(\/?)at\b/gi, "<$1\u200bat");
  const mentioned: GroupUser[] = [];
  const unknown: string[] = [];
  const names = [...new Set(users.map((u) => u.name))].sort((a, b) => b.length - a.length);
  const out: string[] = [];
  const plain: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const boundary = i === 0 || /[\s(（,，:：;；、"'“‘\[【]/.test(text[i - 1]!);
    if (ch !== "@" || !boundary) { out.push(ch); plain.push(ch); i++; continue; }
    const rest = text.slice(i + 1);
    const idMatch = /^(ou_[A-Za-z0-9]{6,64})/.exec(rest);
    if (idMatch !== null) {
      const user = users.find((u) => u.id === idMatch[1]) ?? { id: idMatch[1]!, name: idMatch[1]! };
      out.push('<at user_id="' + user.id + '">' + user.name + "</at>");
      plain.push("@" + user.name);
      mentioned.push(user);
      i += 1 + idMatch[1]!.length;
      continue;
    }
    const name = names.find((n) => rest.toLowerCase().startsWith(n.toLowerCase()) && !/[\p{L}\p{N}_]/u.test(rest[n.length] ?? " "));
    if (name === undefined) {
      const word = /^[\p{L}\p{N}_.-]+/u.exec(rest)?.[0];
      if (word !== undefined) unknown.push(word);
      out.push(ch); plain.push(ch); i++; continue;
    }
    const candidates = users.filter((u) => u.name.toLowerCase() === name.toLowerCase());
    if (candidates.length > 1) return { ok: false, name, candidates };
    out.push('<at user_id="' + candidates[0]!.id + '">' + candidates[0]!.name + "</at>");
    plain.push("@" + candidates[0]!.name);
    mentioned.push(candidates[0]!);
    i += 1 + name.length;
  }
  text = out.join("");
  return { ok: true, text, plain: plain.join(""), mentioned, unknown };
}
