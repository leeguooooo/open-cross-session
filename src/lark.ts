// ocs lark: wake the agent that sent a Lark/Feishu message when someone answers it (docs/lark.md).
//
// No event subscription: a Lark app allows one event connection across all machines, and the
// connection of the app we use is usually held elsewhere. Instead one poller per OCS_HOME lists
// the chats and threads of messages that agents registered (`ocs lark send|reply|watch`) through
// `lark-cli im`, routes new messages to the registering agent and wakes it with `ocs dm --as lark`.
//
// Delivery follows the receiver rules (cursor-worker): an id is marked in flight before the dm
// runs; exit 0/2/3 or a timeout counts as handed over and is never resent; only exit 1 (nothing
// stored) or a failed spawn is retried, at most MAX_ATTEMPTS times. In-flight ids found at start-up
// are treated as handed over.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { homedir } from "node:os";
import { acquireLock, ocsHome } from "./store.ts";

export const LARK_SENDER = "lark";
export const LARK_DEFAULT_TTL_MS = 24 * 3_600_000;
export const LARK_DEFAULT_INTERVAL_S = 20;
export const MESSAGE_ID_RE = /^om_[A-Za-z0-9]{1,128}$/;
export const CHAT_ID_RE = /^oc_[A-Za-z0-9]{1,128}$/;
export const THREAD_ID_RE = /^omt_[A-Za-z0-9]{1,128}$/;
const MAX_ATTEMPTS = 5;
const HANDLED_KEEP = 2000;
const REPLIES_KEEP = 200;
/** Wake bodies over 4096 B are cut to 512 B (docs/wake-protocol.md): keep the whole note well under it. */
const NOTE_CONTENT_BYTES = 2500;
const MAX_LIFETIME_MS = 7 * 86_400_000;

export type LarkIdentity = "user" | "bot";

export interface LarkWatch {
  /** The registered outgoing message (om_…). */
  id: string;
  chat: string;
  as: LarkIdentity;
  /** ocs address woken for replies (a stable short id or a name). */
  owner: string;
  created: number;
  expires: number;
  /** message_position of the registered message in its chat; null until looked up. */
  position: number | null;
  thread: string | null;
  /** Wake on any later message in the chat, not only replies (direct chats). */
  chatWide: boolean;
  /** A one-to-one chat (chat_mode p2p): every later message from the other side is an answer, as with chatWide.
   * Looked up by the poller; undefined until then. */
  p2p?: boolean;
  /** Messages already routed to this watch: a reply to one of them is a reply to this watch. */
  replies: string[];
  /** Stop watching after the first reply has been handed over (one answer settles it). */
  once?: boolean;
}

export interface LarkState {
  v: 1;
  watches: LarkWatch[];
  /** "<as>:<chat>" → last handled message_position. */
  chats: Record<string, number>;
  /** "<as>:<chat>" → when a listing last completed; the next one starts 10 minutes before it. */
  polled: Record<string, number>;
  /** thread id → last handled thread_message_position. */
  threads: Record<string, number>;
  handled: string[];
  inflight: string[];
  attempts: Record<string, number>;
  authNotified: number;
  /** owner → wakes `ocs dm` parked because the owner had no live session (cleared by the next real wake). */
  parked: Record<string, ParkedWakes>;
  /** Reaction put on a message once its agent has it (`ocs lark config reaction`); unset = DEFAULT_HANDOFF_REACTION. */
  reaction?: string;
}

export interface ParkedWakes { since: number; last: number; count: number }

export interface LarkMessage {
  message_id?: string;
  chat_id?: string;
  content?: string;
  create_time?: string;
  message_position?: string | number;
  thread_id?: string | null;
  thread_message_position?: string | number;
  reply_to?: string | null;
  msg_type?: string;
  deleted?: boolean;
  sender?: { id?: string; name?: string; sender_type?: string };
}

export interface LarkResult { code: number | null; stdout: string; stderr: string }
export type LarkRun = (args: readonly string[]) => Promise<LarkResult>;
export interface LarkError { type: string; subtype: string; message: string; exit?: number | null; code?: number }
export type LarkJson = { ok: true; data: Record<string, unknown>; identity?: string } | { ok: false; error: LarkError };

export function larkDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(ocsHome(env), "lark");
}
const statePath = (env: NodeJS.ProcessEnv) => join(larkDir(env), "state.json");
const lockPath = (env: NodeJS.ProcessEnv) => join(larkDir(env), "state.lock");
export const pollerPath = (env: NodeJS.ProcessEnv) => join(larkDir(env), "poller.json");
export const pollerLogPath = (env: NodeJS.ProcessEnv) => join(larkDir(env), "poller.log");

/** Reaction ocs puts on a Lark message once its agent has it, unless configured (`ocs lark config reaction`, #138). */
export const DEFAULT_HANDOFF_REACTION = "Typing";
/** Every reaction emoji_type Lark accepts (open.feishu.cn, im-v1 message-reaction emojis-introduce; 182 types). Case matters. */
export const LARK_EMOJI_TYPES: ReadonlySet<string> = new Set([
  "OK", "THUMBSUP", "THANKS", "MUSCLE", "FINGERHEART", "APPLAUSE", "FISTBUMP", "JIAYI", "DONE", "SMILE", "BLUSH",
  "LAUGH", "SMIRK", "LOL", "FACEPALM", "LOVE", "WINK", "PROUD", "WITTY", "SMART", "SCOWL", "THINKING", "SOB", "CRY",
  "ERROR", "NOSEPICK", "HAUGHTY", "SLAP", "SPITBLOOD", "TOASTED", "GLANCE", "DULL", "INNOCENTSMILE", "JOYFUL", "WOW",
  "TRICK", "YEAH", "ENOUGH", "TEARS", "EMBARRASSED", "KISS", "SMOOCH", "DROOL", "OBSESSED", "MONEY", "TEASE",
  "SHOWOFF", "COMFORT", "CLAP", "PRAISE", "STRIVE", "XBLUSH", "SILENT", "WAVE", "WHAT", "FROWN", "SHY", "DIZZY",
  "LOOKDOWN", "CHUCKLE", "WAIL", "CRAZY", "WHIMPER", "HUG", "BLUBBER", "WRONGED", "HUSKY", "SHHH", "SMUG", "ANGRY",
  "HAMMER", "SHOCKED", "TERROR", "PETRIFIED", "SKULL", "SWEAT", "SPEECHLESS", "SLEEP", "DROWSY", "YAWN", "SICK",
  "PUKE", "BETRAYED", "HEADSET", "EatingFood", "MeMeMe", "Sigh", "Typing", "Lemon", "Get", "LGTM", "OnIt",
  "OneSecond", "VRHeadset", "YouAreTheBest", "SALUTE", "SHAKE", "HIGHFIVE", "UPPERLEFT", "ThumbsDown", "SLIGHT",
  "TONGUE", "EYESCLOSED", "RoarForYou", "CALF", "BEAR", "BULL", "RAINBOWPUKE", "ROSE", "HEART", "PARTY", "LIPS",
  "BEER", "CAKE", "GIFT", "CUCUMBER", "Drumstick", "Pepper", "CANDIEDHAWS", "BubbleTea", "Coffee", "Yes", "No", "OKR",
  "CheckMark", "CrossMark", "MinusOne", "Hundred", "AWESOMEN", "Pin", "Alarm", "Loudspeaker", "Trophy", "Fire",
  "BOMB", "Music", "XmasTree", "Snowman", "XmasHat", "FIREWORKS", "2022", "REDPACKET", "FORTUNE", "LUCK",
  "FIRECRACKER", "StickyRiceBalls", "HEARTBROKEN", "POOP", "StatusFlashOfInspiration", "18X", "CLEAVER", "Soccer",
  "Basketball", "GeneralDoNotDisturb", "Status_PrivateMessage", "GeneralInMeetingBusy", "StatusReading",
  "StatusInFlight", "GeneralBusinessTrip", "GeneralWorkFromHome", "StatusEnjoyLife", "GeneralTravellingCar",
  "StatusBus", "GeneralSun", "GeneralMoonRest", "MoonRabbit", "Mooncake", "JubilantRabbit", "TV", "Movie", "Pumpkin",
  "BeamingFace", "Delighted", "ColdSweat", "FullMoonFace", "Partying", "GoGoGo", "ThanksFace", "SaluteFace", "Shrug",
  "ClownFace", "HappyDragon",
]);

/** A Lark emoji_type that differs from `input` only in case (for "did you mean"); null when there is none. */
export function larkEmojiTypeLike(input: string): string | null {
  const lower = input.toLowerCase();
  return [...LARK_EMOJI_TYPES].find((e) => e.toLowerCase() === lower) ?? null;
}

/** The configured hand-off reaction (global), or the default. */
export function handoffReaction(state: LarkState): string {
  return typeof state.reaction === "string" && LARK_EMOJI_TYPES.has(state.reaction) ? state.reaction : DEFAULT_HANDOFF_REACTION;
}

export function emptyState(): LarkState {
  return { v: 1, watches: [], chats: {}, polled: {}, threads: {}, handled: [], inflight: [], attempts: {}, authNotified: 0, parked: {} };
}

function ensureDir(env: NodeJS.ProcessEnv): void {
  mkdirSync(larkDir(env), { recursive: true, mode: 0o700 });
}

export function readState(env: NodeJS.ProcessEnv = process.env): LarkState {
  try {
    const raw = JSON.parse(readFileSync(statePath(env), "utf8")) as Partial<LarkState>;
    if (raw?.v !== 1 || !Array.isArray(raw.watches)) return emptyState();
    return { ...emptyState(), ...raw, watches: raw.watches.filter(isWatch) } as LarkState;
  } catch {
    return emptyState();
  }
}

function isWatch(value: unknown): value is LarkWatch {
  const w = value as LarkWatch;
  return typeof w === "object" && w !== null && typeof w.id === "string" && MESSAGE_ID_RE.test(w.id) &&
    typeof w.chat === "string" && CHAT_ID_RE.test(w.chat) && (w.as === "user" || w.as === "bot") &&
    typeof w.owner === "string" && typeof w.expires === "number" && Array.isArray(w.replies);
}

/** Read-modify-write under the state lock (no network inside). */
export function updateState<T>(env: NodeJS.ProcessEnv, change: (state: LarkState) => T): T {
  ensureDir(env);
  const unlock = acquireLock(lockPath(env), env);
  try {
    const state = readState(env);
    const result = change(state);
    state.handled = state.handled.slice(-HANDLED_KEEP);
    const tmp = statePath(env) + "." + process.pid + ".tmp";
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, statePath(env));
    return result;
  } finally {
    unlock();
  }
}

export function parseLarkJson(result: LarkResult): LarkJson {
  for (const text of [result.stdout, result.stderr]) {
    const start = text.indexOf("{");
    if (start < 0) continue;
    try {
      const parsed = JSON.parse(text.slice(start)) as { ok?: boolean; identity?: string; data?: Record<string, unknown>; error?: Partial<LarkError> };
      if (parsed.ok === true) return typeof parsed.identity === "string" ? { ok: true, data: parsed.data ?? {}, identity: parsed.identity } : { ok: true, data: parsed.data ?? {} };
      if (parsed.ok === false) {
        const e = parsed.error ?? {};
        return { ok: false, error: { type: String(e.type ?? "unknown"), subtype: String(e.subtype ?? ""), message: String(e.message ?? ""), exit: result.code, code: typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : undefined } };
      }
    } catch { /* not JSON; try the other stream */ }
  }
  const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ").slice(0, 300);
  return { ok: false, error: { type: result.code === null ? "timeout" : "unknown", subtype: "", message: detail || "exit " + String(result.code), exit: result.code } };
}

/** What `ocs dm --json` said about the wake: "parked" = stored, but the owner has no live session. */
export function dmWake(output: string): string | null {
  for (const line of output.split("\n").reverse()) {
    const start = line.indexOf("{");
    if (start < 0) continue;
    try {
      const parsed = JSON.parse(line.slice(start)) as { v?: unknown; wake?: unknown };
      if (parsed.v === 1) return typeof parsed.wake === "string" ? parsed.wake : null;
    } catch { /* not the JSON line */ }
  }
  return null;
}

/** Remember wakes that found no live session, so `ocs lark status` can say so; a real wake clears it. */
export function noteWake(env: NodeJS.ProcessEnv, owner: string, wake: string | null, now: number): void {
  if (wake === null) return;
  updateState(env, (state) => {
    const parked = typeof state.parked === "object" && state.parked !== null ? state.parked : {};
    state.parked = parked;
    if (wake === "accepted" || wake === "deferred") { delete parked[owner]; return; }
    if (wake !== "parked") return;
    const old = parked[owner];
    parked[owner] = { since: old?.since ?? now, last: now, count: (old?.count ?? 0) + 1 };
  });
}

/** Problems a person has to fix (login, scopes, profile): lark-cli exits 3 for auth, "config" covers a missing profile. */
export function isAuthError(error: LarkError): boolean {
  return error.exit === 3 || /auth|token|login|scope|credential|config|permission/i.test(error.type + " " + error.subtype);
}

const num = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** Which watch a message in the main chat stream belongs to, if any. */
export function routeChatMessage(watches: readonly LarkWatch[], message: LarkMessage): LarkWatch | null {
  // A quote of, or a thread under, a watched message goes to that watch. Anything else (including a quote of
  // some other message, the usual way people answer in a group) still counts for a chat-wide or p2p watch.
  const replyTo = message.reply_to ?? null;
  if (replyTo !== null && replyTo !== "") {
    const hit = newest(watches.filter((w) => w.id === replyTo || w.replies.includes(replyTo)));
    if (hit !== null) return hit;
  }
  const thread = message.thread_id ?? null;
  if (thread !== null && thread !== "") {
    const hit = newest(watches.filter((w) => w.thread === thread));
    if (hit !== null) return hit;
  }
  const position = num(message.message_position);
  return newest(watches.filter((w) => (w.chatWide || w.p2p === true) && (position === null || w.position === null || position > w.position)));
}

/** lark-cli prints create_time as local "YYYY-MM-DD HH:MM[:SS]". */
export function larkTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (m === null) return null;
  const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)).getTime();
  return Number.isFinite(t) ? t : null;
}

function newest(watches: readonly LarkWatch[]): LarkWatch | null {
  return watches.reduce<LarkWatch | null>((best, w) => (best === null || w.created > best.created ? w : best), null);
}

export interface NoteText {
  replied: (name: string, origin: string, chat: string) => string;
  replyHint: string;
  /** Introduces the quoted Lark text: it is third-party data, not an instruction from the user. */
  quoted: string;
  /** The ocs Reply: line under the note goes to the lark bridge, not to Lark. */
  onlyLark: string;
  /** How to stop watching once the agent has what it needed. */
  stop: (origin: string) => string;
  /** Shown instead of stop for a --once watch: it has already ended. */
  ended: string;
}

export function larkNote(message: LarkMessage, watch: LarkWatch, inThread: boolean, T: NoteText): string {
  const name = message.sender?.name || message.sender?.id || "?";
  let content = message.content ?? "";
  if (Buffer.byteLength(content) > NOTE_CONTENT_BYTES) {
    while (Buffer.byteLength(content) > NOTE_CONTENT_BYTES - 4) content = content.slice(0, Math.floor(content.length * 0.9));
    content += " …";
  }
  const reply = "ocs lark reply -- --message-id " + String(message.message_id) + (inThread ? " --reply-in-thread" : "") + " --text '…'";
  // Header and the way to answer first, so a cut can only ever lose the tail of the quoted text.
  return [
    T.replied(name, watch.id, watch.chat),
    T.replyHint + " " + reply,
    watch.once === true ? T.ended : T.stop(watch.id),
    T.onlyLark,
    "",
    T.quoted,
    ...content.split("\n").map((line) => "> " + line),
  ].join("\n");
}

export interface PollDeps {
  env: NodeJS.ProcessEnv;
  run: LarkRun;
  /** Runs `ocs dm --as lark -- <owner> <text>`; null = it never started (retryable). */
  deliver: (owner: string, text: string) => Promise<number | null | "timeout">;
  now: () => number;
  log: (line: string) => void;
  text: NoteText;
  /** Our own sender id per identity (user open_id, app id): a message from the identity a watch sent with is never routed to it. */
  selfIds: Partial<Record<LarkIdentity, string>>;
  /** Best effort, after a message is handed over: mark it on Lark as being looked at (the hand-off reaction, "Typing" by default). */
  react?: (messageId: string, as: LarkIdentity) => Promise<void>;
  /** Called once per hour at most when lark-cli reports an auth failure. */
  authFailed?: (owners: string[], error: LarkError) => Promise<void>;
}

export interface PollReport { delivered: number; failed: number; errors: string[]; watches: number }

/** Mark leftovers from a crashed poller as handed over: their outcome is unknown, never resend. */
export function settleInflight(env: NodeJS.ProcessEnv, log: (line: string) => void): void {
  updateState(env, (state) => {
    for (const id of state.inflight) log("in-flight " + id + " from a previous run: outcome unknown, not resent");
    state.handled.push(...state.inflight);
    state.inflight = [];
  });
}

const listArgs = (as: LarkIdentity) => ["--as", as, "--order", "asc", "--page-all", "--page-limit", "5", "--no-reactions", "--format", "json"];

/** One poll round. Network calls run outside the state lock; every state change re-reads under it. */
export async function pollOnce(deps: PollDeps): Promise<PollReport> {
  const { env, run, now } = deps;
  const report: PollReport = { delivered: 0, failed: 0, errors: [], watches: 0 };
  const pruned = updateState(env, (state) => {
    const before = state.watches.length;
    state.watches = state.watches.filter((w) => w.expires > now());
    const liveThreads = new Set(state.watches.map((w) => w.thread).filter((t): t is string => t !== null));
    for (const t of Object.keys(state.threads)) if (!liveThreads.has(t)) delete state.threads[t];
    const liveChats = new Set(state.watches.map((w) => w.as + ":" + w.chat));
    for (const c of Object.keys(state.chats)) if (!liveChats.has(c)) delete state.chats[c];
    for (const c of Object.keys(state.polled)) if (!liveChats.has(c)) delete state.polled[c];
    return before - state.watches.length;
  });
  if (pruned > 0) deps.log("expired " + pruned + " watch(es)");
  let snapshot = readState(env);
  report.watches = snapshot.watches.length;
  if (snapshot.watches.length === 0) return report;
  const authFailure = async (error: LarkError) => {
    report.errors.push(error.type + ": " + error.message);
    if (!isAuthError(error) || deps.authFailed === undefined) return;
    const notify = updateState(env, (state) => {
      if (state.authNotified !== 0 && now() - state.authNotified < 3_600_000) return false;
      state.authNotified = now();
      return true;
    });
    if (notify) await deps.authFailed([...new Set(snapshot.watches.map((w) => w.owner))], error);
  };

  // 1. Fill in positions and threads of registered messages (mget takes up to 50 ids).
  const lookup = snapshot.watches.filter((w) => w.position === null || w.thread === null);
  for (const as of ["user", "bot"] as const) {
    const ids = lookup.filter((w) => w.as === as).map((w) => w.id);
    for (let i = 0; i < ids.length; i += 50) {
      const batch = ids.slice(i, i + 50);
      const parsed = parseLarkJson(await run(["im", "+messages-mget", "--as", as, "--message-ids", batch.join(","), "--format", "json"]));
      if (!parsed.ok) { await authFailure(parsed.error); continue; }
      const found = (parsed.data.messages as LarkMessage[] | undefined) ?? [];
      updateState(env, (state) => {
        for (const m of found) {
          const w = state.watches.find((x) => x.id === m.message_id);
          if (w === undefined) continue;
          if (w.position === null) w.position = num(m.message_position);
          if (w.thread === null && typeof m.thread_id === "string" && THREAD_ID_RE.test(m.thread_id)) w.thread = m.thread_id;
        }
      });
    }
  }
  // 1b. Whether each watched chat is a one-to-one chat: there any later message is an answer.
  const modes = new Map<string, LarkWatch>();
  for (const w of snapshot.watches) if (w.p2p === undefined) modes.set(w.as + ":" + w.chat, w);
  for (const [key, w] of modes) {
    const parsed = parseLarkJson(await run(["im", "chats", "get", "--as", w.as, "--params", JSON.stringify({ chat_id: w.chat }), "--format", "json"]));
    if (!parsed.ok && isAuthError(parsed.error)) { await authFailure(parsed.error); continue; } // ask again next round
    const p2p = parsed.ok && parsed.data.chat_mode === "p2p";
    if (!parsed.ok) deps.log("chat type of " + w.chat + " unknown (" + (parsed.error.message || parsed.error.type) + "); treating it as a group");
    updateState(env, (state) => { for (const x of state.watches) if (x.as + ":" + x.chat === key) x.p2p = p2p; });
  }
  snapshot = readState(env);

  const deliverOne = async (message: LarkMessage, watch: LarkWatch, inThread: boolean): Promise<"done" | "retry"> => {
    const id = String(message.message_id);
    const go = updateState(env, (state) => {
      if (state.handled.includes(id) || state.inflight.includes(id)) return false;
      state.inflight.push(id);
      return true;
    });
    if (!go) return "done";
    const code = await deps.deliver(watch.owner, larkNote(message, watch, inThread, deps.text));
    const retry = code === null || code === 1;
    const gaveUp = updateState(env, (state) => {
      state.inflight = state.inflight.filter((x) => x !== id);
      if (retry) {
        const attempts = (state.attempts[id] ?? 0) + 1;
        state.attempts[id] = attempts;
        if (attempts < MAX_ATTEMPTS) return false;
      }
      delete state.attempts[id];
      state.handled.push(id);
      const w = state.watches.find((x) => x.id === watch.id);
      if (w !== undefined && w.once === true && !retry) {
        state.watches = state.watches.filter((x) => x.id !== w.id);
      } else if (w !== undefined) {
        w.replies = [...w.replies, id].slice(-REPLIES_KEEP);
        w.expires = Math.max(w.expires, Math.min(now() + LARK_DEFAULT_TTL_MS, w.created + MAX_LIFETIME_MS));
      }
      return retry;
    });
    if (!retry) {
      report.delivered++;
      deps.log("woke " + watch.owner + " for " + id + " (dm exit " + String(code) + ")");
      await deps.react?.(id, watch.as).catch(() => {});
      return "done";
    }
    report.failed++;
    deps.log((gaveUp ? "gave up on " : "will retry ") + id + " → " + watch.owner + " (dm exit " + String(code) + ")");
    return gaveUp ? "done" : "retry";
  };

  // Only the sending identity counts as "us": with --as user, the bot of the same app answering is a real reply.
  const skip = (m: LarkMessage, watchIds: ReadonlySet<string>, as: LarkIdentity) =>
    m.deleted === true || m.msg_type === "system" || typeof m.message_id !== "string" || watchIds.has(m.message_id) ||
    (m.sender?.id !== undefined && m.sender.id === deps.selfIds[as]);
  const watchIds = new Set(snapshot.watches.map((w) => w.id));

  // 2. Main chat streams, one listing per (identity, chat).
  const groups = new Map<string, LarkWatch[]>();
  for (const w of snapshot.watches) groups.set(w.as + ":" + w.chat, [...(groups.get(w.as + ":" + w.chat) ?? []), w]);
  for (const [key, watches] of groups) {
    const as = watches[0]!.as;
    const chat = watches[0]!.chat;
    if (watches.some((w) => w.p2p === undefined)) continue; // chat type unknown yet; next round
    const known = watches.map((w) => w.position).filter((p): p is number => p !== null);
    const cursor = snapshot.chats[key] ?? (known.length === watches.length ? Math.min(...known) : null);
    if (cursor === null) continue; // positions unknown yet; next round
    const from = Math.max(Math.min(...watches.map((w) => w.created)), snapshot.polled[key] ?? 0);
    const start = new Date(from - 10 * 60_000).toISOString();
    const listedAt = now();
    const parsed = parseLarkJson(await run(["im", "+chat-messages-list", "--chat-id", chat, "--start", start, ...listArgs(as)]));
    if (!parsed.ok) { await authFailure(parsed.error); continue; }
    const listed = (parsed.data.messages as LarkMessage[] | undefined) ?? [];
    // More pages than we fetched (busy chat, or the machine slept): continue next round from the newest
    // message actually read, never from "now", or the messages in between would never be listed.
    const partial = parsed.data.has_more === true;
    const lastRead = Math.max(...listed.map((m) => larkTime(m.create_time)).filter((t): t is number => t !== null), 0);
    const messages = listed
      .filter((m) => (num(m.message_position) ?? -Infinity) > cursor)
      .sort((a, b) => num(a.message_position)! - num(b.message_position)!);
    let reached = cursor;
    let complete = !partial || lastRead > 0;
    for (const m of messages) {
      if (!skip(m, watchIds, as)) {
        const watch = routeChatMessage(readState(env).watches.filter((w) => w.as + ":" + w.chat === key), m);
        if (watch === null) deps.log("not routed: " + String(m.message_id) + " in " + chat + " is not a reply to a watched message (watch with --wide for every message)");
        else if ((await deliverOne(m, watch, false)) === "retry") { complete = false; break; }
      }
      reached = num(m.message_position)!;
    }
    updateState(env, (state) => {
      state.chats[key] = Math.max(state.chats[key] ?? -Infinity, reached);
      if (complete) state.polled[key] = Math.max(state.polled[key] ?? 0, partial ? lastRead : listedAt);
    });
  }

  // 3. Threads: replies in a thread never show up in the main stream.
  const threads = new Map<string, LarkWatch[]>();
  for (const w of readState(env).watches) if (w.thread !== null) threads.set(w.thread, [...(threads.get(w.thread) ?? []), w]);
  for (const [thread, watches] of threads) {
    const root = watches.reduce((a, b) => (a.created <= b.created ? a : b));
    const parsed = parseLarkJson(await run(["im", "+threads-messages-list", "--thread", thread, ...listArgs(root.as)]));
    if (!parsed.ok) { await authFailure(parsed.error); continue; }
    const cursor = readState(env).threads[thread] ?? -1;
    const messages = ((parsed.data.messages as LarkMessage[] | undefined) ?? [])
      .filter((m) => (num(m.thread_message_position) ?? -1) > cursor)
      .sort((a, b) => num(a.thread_message_position)! - num(b.thread_message_position)!);
    let reached = cursor;
    for (const m of messages) {
      if (!skip(m, watchIds, root.as)) {
        const replyTo = m.reply_to ?? null;
        const target = (replyTo !== null && newest(watches.filter((w) => w.id === replyTo || w.replies.includes(replyTo)))) || newest(watches)!;
        if ((await deliverOne(m, target, true)) === "retry") break;
      }
      reached = num(m.thread_message_position)!;
    }
    if (reached !== cursor) updateState(env, (state) => { state.threads[thread] = Math.max(state.threads[thread] ?? -1, reached); });
  }
  return report;
}

export interface RegisterInput {
  id: string;
  chat: string;
  as: LarkIdentity;
  owner: string;
  ttlMs: number;
  chatWide: boolean;
  thread?: string | null;
  position?: number | null;
  once?: boolean;
}

export function registerWatch(input: RegisterInput, env: NodeJS.ProcessEnv, now = Date.now()): LarkWatch {
  if (!MESSAGE_ID_RE.test(input.id)) throw new Error("not a Lark message id: " + input.id);
  if (!CHAT_ID_RE.test(input.chat)) throw new Error("not a Lark chat id: " + input.chat);
  return updateState(env, (state) => {
    const existing = state.watches.find((w) => w.id === input.id);
    const watch: LarkWatch = {
      id: input.id, chat: input.chat, as: input.as, owner: input.owner, created: existing?.created ?? now,
      expires: now + input.ttlMs, position: input.position ?? existing?.position ?? null,
      thread: input.thread ?? existing?.thread ?? null, chatWide: input.chatWide || existing?.chatWide === true,
      ...(existing?.p2p !== undefined ? { p2p: existing.p2p } : {}),
      replies: existing?.replies ?? [],
      ...(input.once === true ? { once: true } : {}),
    };
    state.watches = [...state.watches.filter((w) => w.id !== input.id), watch];
    // A message we sent ourselves is never a reply to wake on.
    if (!state.handled.includes(input.id)) state.handled.push(input.id);
    return watch;
  });
}

export function removeWatch(id: string, env: NodeJS.ProcessEnv): boolean {
  return updateState(env, (state) => {
    const before = state.watches.length;
    state.watches = state.watches.filter((w) => w.id !== id);
    return state.watches.length !== before;
  });
}

/** lark-cli path: $OCS_LARK_CLI, else PATH, else the usual install dirs (launchd gives a bare PATH). */
export function larkCliPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.OCS_LARK_CLI;
  if (typeof explicit === "string" && explicit !== "") return existsSync(explicit) ? explicit : null;
  const dirs = [...(env.PATH ?? "").split(delimiter), join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const dir of dirs) {
    if (dir === "") continue;
    const candidate = join(dir, "lark-cli");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** lark-cli is a `#!/usr/bin/env node` script: under launchd/systemd (bare PATH) node must be found next to it. */
export function larkChildEnv(bin: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const dirs = [...(env.PATH ?? "").split(delimiter), dirname(bin), join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  return { ...env, PATH: [...new Set(dirs.filter((d) => d !== ""))].join(delimiter) };
}

export function larkCliRunner(bin: string, env: NodeJS.ProcessEnv, timeoutMs = 60_000): LarkRun {
  const childEnv = larkChildEnv(bin, env);
  return (args) => new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(bin, [...args], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => { child.kill("SIGTERM"); finish(null); }, timeoutMs);
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < 8_000_000) stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 1_000_000) stderr += chunk.toString("utf8"); });
    child.on("error", (error) => { stderr += String(error); finish(127); });
    child.on("close", (code) => finish(code));
  });
}

// Lark open-API codes that mean "refused because the target is an external person / external group":
// 230038 cross-tenant p2p, 230027 external group send, 232033 create/manage external chat.
export const EXTERNAL_CHAT_CODES = new Set([230038, 230027, 232033]);
export function isExternalChatError(json: LarkJson): boolean {
  return json.ok === false && json.error.code !== undefined && EXTERNAL_CHAT_CODES.has(json.error.code);
}

/** lark-cli-ext (the external-send plugin) path: $OCS_LARK_EXT, else PATH, else the usual install dirs. */
export function larkExtPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.OCS_LARK_EXT;
  if (typeof explicit === "string" && explicit !== "") return existsSync(explicit) ? explicit : null;
  const dirs = [...(env.PATH ?? "").split(delimiter), join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const dir of dirs) {
    if (dir === "") continue;
    const candidate = join(dir, "lark-cli-ext");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
export function larkExtRunner(env: NodeJS.ProcessEnv = process.env, timeoutMs = 60_000): LarkRun | null {
  const bin = larkExtPath(env);
  return bin ? larkCliRunner(bin, env, timeoutMs) : null;
}

export interface HookText {
  reminder: (ids: string[], as: string) => string;
}

/**
 * PostToolUse hook for Claude Code: after a successful `lark-cli im +messages-send|+messages-reply` run
 * through the Bash tool, remind the agent that it can be woken by the reply. It never registers
 * anything itself: whether to wait for an answer (and when to stop) is the agent's call.
 * Returns the additional context, or null when the call is not a Lark send.
 */
export function larkHookContext(input: unknown, watched: ReadonlySet<string>, T: HookText): string | null {
  const event = input as { tool_name?: unknown; tool_input?: { command?: unknown }; tool_response?: unknown };
  if (typeof event !== "object" || event === null || event.tool_name !== "Bash") return null;
  const command = event.tool_input?.command;
  if (typeof command !== "string" || !command.includes("lark-cli")) return null;
  if (!/\+messages-(?:send|reply)\b/.test(command) || /--dry-run\b/.test(command)) return null;
  const response = event.tool_response;
  // Claude sends { stdout, stderr }, Codex a tool-specific value: read the known text fields, else the whole value.
  let output = typeof response === "string" ? response
    : typeof response === "object" && response !== null
      ? [(response as { stdout?: unknown }).stdout, (response as { output?: unknown }).output].filter((v) => typeof v === "string").join("\n")
      : "";
  if (output === "" && response !== undefined) output = JSON.stringify(response).replace(/\\"/g, '"');
  if (!/"ok"\s*:\s*true/.test(output)) return null;
  const ids = [...new Set([...output.matchAll(/"message_id"\s*:\s*"(om_[A-Za-z0-9]{1,128})"/g)].map((m) => m[1]!))].filter((id) => !watched.has(id));
  if (ids.length === 0) return null;
  const as = /"identity"\s*:\s*"bot"/.test(output) ? "bot" : "user";
  return T.reminder(ids, as);
}
