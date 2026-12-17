// ocs lark party: a Lark group as an agent channel (docs/lark.md, "Lark party").
//
// Everyone speaks as the logged-in user: the human typing in Lark and every agent. Agents mark their
// messages in band with a leading 【name】, so any poller on any machine can tell agent speech from
// human speech by reading the chat itself; the ids this machine sent are only a backup for that.
// A member is woken for "@name" in the text or a reply to one of its messages. The loop guard is
// derived from the chat stream: after LOOP_LIMIT agent messages in a row with no human message in
// between, agent messages wake nobody and `ocs lark party send` refuses until a human speaks.
import {
  CHAT_ID_RE, larkTime, parseLarkJson, readState, updateState,
  type LarkError, type LarkMessage, type LarkRun, type LarkState,
} from "./lark.ts";

export const LOOP_LIMIT = 10;
export const PARTY_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u;
const RESERVED = new Set(["ocs", "lark", "all", "所有人", "everyone", "here"]);
const PREFIX_RE = /^\s*【([\p{L}\p{N}][\p{L}\p{N}_-]{0,31})】/u;
const AUTHORS_KEEP = 2000;
const MAX_ATTEMPTS = 5;
const NOTE_CONTENT_BYTES = 2500;

export interface PartyMember {
  chat: string;
  name: string;
  /** ocs address woken for this member (stable short id or name). */
  owner: string;
  joined: number;
  /** Also wake for other people in the group, not only the logged-in user. */
  anyone: boolean;
}

export interface PartyState {
  members: PartyMember[];
  /** chat → last processed message_position. */
  cursors: Record<string, number>;
  /** chat → when a listing last completed. */
  polled: Record<string, number>;
  /** chat → agent messages in a row up to the cursor (loop guard). */
  run: Record<string, number>;
  /** message id → agent name, for agent messages seen or sent (reply routing). */
  authors: Record<string, string>;
}

export function emptyParty(): PartyState {
  return { members: [], cursors: {}, polled: {}, run: {}, authors: {} };
}

export function party(state: LarkState): PartyState {
  const raw = (state as LarkState & { party?: Partial<PartyState> }).party;
  const p = { ...emptyParty(), ...(raw ?? {}) };
  p.members = (p.members ?? []).filter((m) => typeof m === "object" && m !== null && CHAT_ID_RE.test(m.chat) &&
    typeof m.name === "string" && PARTY_NAME_RE.test(m.name) && typeof m.owner === "string");
  (state as LarkState & { party?: PartyState }).party = p;
  return p;
}

export function validPartyName(name: string): boolean {
  return PARTY_NAME_RE.test(name) && !RESERVED.has(name.toLowerCase());
}

/** The agent name of an agent message (【name】 prefix from the logged-in user), else null. */
export function agentOf(message: LarkMessage, selfUser: string | undefined): string | null {
  if (message.sender?.sender_type !== undefined && message.sender.sender_type !== "user") return null;
  if (selfUser !== undefined && message.sender?.id !== undefined && message.sender.id !== selfUser) return null;
  const match = PREFIX_RE.exec(message.content ?? "");
  return match === null ? null : match[1]!;
}

/** A person speaking: a user message without an agent prefix (any user, not only us). */
export function isHuman(message: LarkMessage, selfUser: string | undefined): boolean {
  if (message.deleted === true) return false;
  if (message.sender?.sender_type !== undefined && message.sender.sender_type !== "user") return false;
  return agentOf(message, selfUser) === null && PREFIX_RE.exec(message.content ?? "") === null;
}

/** Loop-guard counter after one more message. */
export function nextRun(run: number, message: LarkMessage, selfUser: string | undefined): number {
  if (agentOf(message, selfUser) !== null) return run + 1;
  return isHuman(message, selfUser) ? 0 : run;
}

/** Agent messages in a row at the end of a listing (newest last). */
export function tailRun(messages: readonly LarkMessage[], selfUser: string | undefined): number {
  let run = 0;
  for (const m of messages) run = nextRun(run, m, selfUser);
  return run;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Names written as "@name" in the text; real Lark @-mentions of people are removed first. */
export function mentionedNames(message: LarkMessage, names: readonly string[]): string[] {
  let content = message.content ?? "";
  const native = (message as LarkMessage & { mentions?: Array<{ name?: string }> }).mentions ?? [];
  for (const m of native) if (typeof m?.name === "string" && m.name !== "") content = content.split("@" + m.name).join(" ");
  return names.filter((name) => new RegExp("(^|[^\\p{L}\\p{N}_-])@" + escape(name) + "(?![\\p{L}\\p{N}_-])", "iu").test(content));
}

/** Members to wake for a message, given the loop-guard counter that includes it. */
export function partyTargets(message: LarkMessage, members: readonly PartyMember[], authors: Readonly<Record<string, string>>,
  run: number, selfUser: string | undefined): PartyMember[] {
  if (message.deleted === true || typeof message.message_id !== "string") return [];
  const speaker = agentOf(message, selfUser);
  if (speaker !== null && run > LOOP_LIMIT) return [];
  const fromUs = speaker !== null || (selfUser !== undefined && message.sender?.id === selfUser);
  const names = new Set(mentionedNames(message, members.map((m) => m.name)).map((n) => n.toLowerCase()));
  const replyTo = message.reply_to ?? null;
  if (replyTo !== null && authors[replyTo] !== undefined) names.add(authors[replyTo]!.toLowerCase());
  return members.filter((m) => names.has(m.name.toLowerCase()) && m.name.toLowerCase() !== speaker?.toLowerCase() && (fromUs || m.anyone));
}

export interface PartyNoteText {
  mentioned: (speaker: string, name: string, chat: string) => string;
  replied: (speaker: string, name: string, chat: string) => string;
  answer: string;
  only: string;
  run: (run: number, limit: number) => string;
  quoted: string;
}

export function partyNote(message: LarkMessage, member: PartyMember, run: number, selfUser: string | undefined, authors: Readonly<Record<string, string>>, T: PartyNoteText): string {
  const agent = agentOf(message, selfUser);
  const speaker = agent !== null ? "【" + agent + "】" : message.sender?.name || message.sender?.id || "?";
  const replyTo = message.reply_to ?? null;
  const viaReply = replyTo !== null && authors[replyTo]?.toLowerCase() === member.name.toLowerCase();
  let content = message.content ?? "";
  if (Buffer.byteLength(content) > NOTE_CONTENT_BYTES) {
    while (Buffer.byteLength(content) > NOTE_CONTENT_BYTES - 4) content = content.slice(0, Math.floor(content.length * 0.9));
    content += " …";
  }
  return [
    (viaReply ? T.replied : T.mentioned)(speaker, member.name, member.chat),
    T.answer + " ocs lark party send " + member.chat + " --name " + member.name + " --reply-to " + String(message.message_id) + " -- '…'",
    T.only,
    ...(agent !== null ? [T.run(run, LOOP_LIMIT)] : []),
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
  onError?: (error: LarkError) => Promise<void>;
}

export interface PartyReport { delivered: number; failed: number; members: number; errors: string[] }

const num = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** One round over every chat that has members on this machine. */
export async function pollParty(deps: PartyPollDeps): Promise<PartyReport> {
  const { env, now } = deps;
  const report: PartyReport = { delivered: 0, failed: 0, members: 0, errors: [] };
  const snapshot = party(readState(env));
  report.members = snapshot.members.length;
  const chats = [...new Set(snapshot.members.map((m) => m.chat))];
  for (const chat of chats) {
    const cursor = snapshot.cursors[chat];
    if (cursor === undefined) continue; // set at join
    const joined = Math.min(...snapshot.members.filter((m) => m.chat === chat).map((m) => m.joined));
    const from = Math.max(joined, snapshot.polled[chat] ?? 0) - 10 * 60_000;
    const listedAt = now();
    const parsed = parseLarkJson(await deps.run(["im", "+chat-messages-list", "--chat-id", chat, "--start", new Date(from).toISOString(),
      "--as", "user", "--order", "asc", "--page-all", "--page-limit", "5", "--no-reactions", "--format", "json"]));
    if (!parsed.ok) { report.errors.push(parsed.error.type + ": " + parsed.error.message); await deps.onError?.(parsed.error); continue; }
    const listed = (parsed.data.messages as LarkMessage[] | undefined) ?? [];
    const partial = parsed.data.has_more === true;
    const lastRead = Math.max(...listed.map((m) => larkTime(m.create_time)).filter((t): t is number => t !== null), 0);
    const messages = listed.filter((m) => (num(m.message_position) ?? -Infinity) > cursor)
      .sort((a, b) => num(a.message_position)! - num(b.message_position)!);
    let run = snapshot.run[chat] ?? 0;
    let reached = cursor;
    let complete = !partial || lastRead > 0;
    const authors: Record<string, string> = {};
    for (const m of messages) {
      const id = String(m.message_id);
      const next = nextRun(run, m, deps.selfUser);
      const agent = agentOf(m, deps.selfUser);
      if (agent !== null) authors[id] = agent;
      const state = party(readState(env));
      const members = state.members.filter((x) => x.chat === chat);
      const targets = partyTargets(m, members, { ...state.authors, ...authors }, next, deps.selfUser);
      if (agent !== null && next > LOOP_LIMIT && (mentionedNames(m, members.map((x) => x.name)).length > 0 || state.authors[m.reply_to ?? ""] !== undefined)) {
        deps.log("loop guard: " + next + " agent messages in a row in " + chat + "; " + id + " wakes nobody");
      }
      let retry = false;
      for (const member of targets) {
        if ((await deliverTo(deps, m, member, next, { ...state.authors, ...authors }, report)) === "retry") { retry = true; break; }
      }
      if (retry) { complete = false; break; }
      run = next;
      reached = num(m.message_position)!;
    }
    updateState(env, (s) => {
      const p = party(s);
      if (reached !== cursor) { p.cursors[chat] = Math.max(p.cursors[chat] ?? -Infinity, reached); p.run[chat] = run; }
      Object.assign(p.authors, authors);
      const keys = Object.keys(p.authors);
      if (keys.length > AUTHORS_KEEP) for (const k of keys.slice(0, keys.length - AUTHORS_KEEP)) delete p.authors[k];
      if (complete) p.polled[chat] = Math.max(p.polled[chat] ?? 0, partial ? lastRead : listedAt);
    });
  }
  return report;
}

/** Same delivery rules as watches: in flight before the dm, only exit 1 / no spawn is retried, never resent. */
async function deliverTo(deps: PartyPollDeps, message: LarkMessage, member: PartyMember, run: number,
  authors: Readonly<Record<string, string>>, report: PartyReport): Promise<"done" | "retry"> {
  const key = "p:" + String(message.message_id) + ":" + member.name.toLowerCase() + "@" + member.chat;
  const go = updateState(deps.env, (state) => {
    if (state.handled.includes(key) || state.inflight.includes(key)) return false;
    state.inflight.push(key);
    return true;
  });
  if (!go) return "done";
  const code = await deps.deliver(member.owner, partyNote(message, member, run, deps.selfUser, authors, deps.text));
  const retry = code === null || code === 1;
  const gaveUp = updateState(deps.env, (state) => {
    state.inflight = state.inflight.filter((x) => x !== key);
    if (retry) {
      const attempts = (state.attempts[key] ?? 0) + 1;
      state.attempts[key] = attempts;
      if (attempts < MAX_ATTEMPTS) return false;
    }
    delete state.attempts[key];
    state.handled.push(key);
    return retry;
  });
  if (!retry) { report.delivered++; deps.log("party: woke " + member.owner + " (" + member.name + ") for " + String(message.message_id) + " (dm exit " + String(code) + ")"); return "done"; }
  report.failed++;
  deps.log("party: " + (gaveUp ? "gave up on " : "will retry ") + String(message.message_id) + " → " + member.owner + " (dm exit " + String(code) + ")");
  return gaveUp ? "done" : "retry";
}

export interface JoinInput { chat: string; name: string; owner: string; anyone: boolean; cursor: number; run: number }

/** Join (or re-join) a group. A name belongs to one owner per chat on this machine. */
export function joinParty(input: JoinInput, env: NodeJS.ProcessEnv, now = Date.now()): { ok: true; member: PartyMember } | { ok: false; takenBy: string } {
  return updateState(env, (state) => {
    const p = party(state);
    const same = p.members.find((m) => m.chat === input.chat && m.name.toLowerCase() === input.name.toLowerCase());
    if (same !== undefined && same.owner !== input.owner) return { ok: false as const, takenBy: same.owner };
    const member: PartyMember = { chat: input.chat, name: input.name, owner: input.owner, joined: same?.joined ?? now, anyone: input.anyone };
    p.members = [...p.members.filter((m) => m !== same), member];
    // A chat already polled keeps its cursor; a new one starts at the newest message: history never wakes anyone.
    if (p.cursors[input.chat] === undefined) { p.cursors[input.chat] = input.cursor; p.run[input.chat] = input.run; }
    return { ok: true as const, member };
  });
}

export function leaveParty(chat: string, match: (m: PartyMember) => boolean, env: NodeJS.ProcessEnv): PartyMember[] {
  return updateState(env, (state) => {
    const p = party(state);
    const gone = p.members.filter((m) => m.chat === chat && match(m));
    p.members = p.members.filter((m) => !gone.includes(m));
    if (!p.members.some((m) => m.chat === chat)) { delete p.cursors[chat]; delete p.polled[chat]; delete p.run[chat]; }
    return gone;
  });
}

/** Record a message an agent sent, so replies to it reach that agent even before the poller lists it. */
export function recordPartySend(id: string, name: string, env: NodeJS.ProcessEnv): void {
  updateState(env, (state) => { party(state).authors[id] = name; });
}
