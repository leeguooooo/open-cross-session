// 待叫醒清单（#154，docs/wake-protocol.md §8）：标了「结果」「仅供知晓」的消息不必每条都单独叫醒接收方。
//
// 每个接收方一份 `$OCS_HOME/wake-queue/<key>.json`，跨频道。里面只有「哪条消息、最晚什么时候叫醒」；正文
// 只在频道日志里，所以这份清单坏了、丢了，消息仍然在 `ocs inbox` / `ocs read` 里，丢的只是提醒。
//
//   * 任何一次叫醒（要决定的、没标的、到点的）都把清单里等着的一起带走，合成一条。
//   * 没人来带，就由一个脱离终端的等待器到点发：每个接收方只有一个，发完退出（心跳 + 锁，同 codex-defer）。
//   * 等待器死了（重启、被杀）：下一个给它发消息的人、或者它自己跑 who / inbox / spawned 时重新派一个。
//
// 不重复：锁内取走一批才发，同一批不会被两个人取到。确定没发出去的放回来重试；发出后结果不明的绝不
// 自己再发一次（铁律 5），只在下一次叫醒里提一行「可能已经通知过」。已经读过的在取走时剔除。

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listNativeSessions } from "./claude-inject.ts";
import { codexThreadBusy } from "./codex-defer.ts";
import { primeCodexDaemon } from "./codex-daemon.ts";
import { codexThreadLivePid } from "./codex-queue.ts";
import { spawnDetached } from "./detach.ts";
import { identityCursorConsumer } from "./inbox.ts";
import { listOcsNames } from "./names.ts";
import { listOpenCodeSessions } from "./opencode.ts";
import { listPiSessions } from "./pi-sessions.ts";
import { seenKey, seenWakes, type SeenSource } from "./seen-wakes.ts";
import { acquireLock, appendReceipt, CHANNEL_RE, loadCursor, ocsHome, readRoutedMessages, type RoutedOcsMessage } from "./store.ts";
import type { AlsoMessage, WakeLang } from "./wake.ts";
import type { NoticeSender } from "./wake-receipt.ts";

export const WAKE_QUEUE_COMMAND = "_wake-queue";
/** 「仅供知晓」最多等这么久。 */
export const FYI_WAIT_MS = 5 * 60_000;
export const FYI_WAIT_MS_ENV = "OCS_WAKE_FYI_MS";
/** 对方正忙时，「结果」最多等这么久；它一空闲就发。 */
export const RESULT_WAIT_MS = 2 * 60_000;
export const RESULT_WAIT_MS_ENV = "OCS_WAKE_RESULT_MS";
/** 「不急」的等对方忙完；一直不闲的也不能永远收不到（§8.1）。 */
export const LOW_WAIT_MS = 2 * 60 * 60_000;
export const LOW_WAIT_MS_ENV = "OCS_WAKE_LOW_MS";
const POLL_MS_ENV = "OCS_IDLE_POLL_MS";
const BEAT_STALE_MS = 30_000;
const GONE_CONFIRMATIONS = 3;
/** 目标不在线时，隔这么久才值得再派一次等待器。 */
const GONE_RETRY_MS = 60_000;
/** 取走之后这么久还没结算：发的那个进程死在半路，按「结果不明」处理。 */
const INFLIGHT_STALE_MS = 5 * 60_000;
/** 超过一天的不再提醒，只留在 inbox 里。 */
const MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_ATTEMPTS = 5;

export interface QueuedWake {
  channel: string;
  seq: number;
  from: string;
  level: "result" | "fyi";
  /** 不急（§8.1）：和「结果」一样等空闲，只是等得更久、排在最后。level 固定写 result，旧版等待器也会照此等；真正标的轻重从日志取。 */
  low?: true;
  replyTo?: number;
  dmReplyTarget?: string;
  lang: WakeLang;
  at: number;
  due: number;
  attempts?: number;
  /** 自己不再触发叫醒，只跟着下一次一起到：maybe = 上次结果不明；failed = 试了多次都没发出去。 */
  passive?: "maybe" | "failed";
}

interface WakeQueue {
  v: 1;
  target: NoticeSender;
  pending: QueuedWake[];
  inflight: Array<{ id: string; at: number; pid: number; items: QueuedWake[] }>;
  /** 目标不在线：这个时间之前不用再派等待器。 */
  retryAt?: number;
}

export type TargetState = "busy" | "idle" | "gone";

const targetId = (t: NoticeSender): string | null =>
  t.kind === "codex" ? t.threadId.toLowerCase()
  : t.kind === "hermes" ? t.sessionKey
  : t.kind === "antigravity" ? t.conversationId
  : t.sessionId;

/** 回执里的 `to`：和各宿主唤醒时用的名字一样，只供人看。 */
export const targetLabel = (t: NoticeSender): string => t.kind === "claude" ? t.name : `${t.kind}-${targetId(t)}`;
/** 排队期间接收方自己已经拿到了，没有再叫醒。 */
export const ALREADY_HAD = "no wake needed, the receiver already had it";

/** 会话 id 大小写有意义（OpenCode），又要当文件名：取摘要。没有会话 id 就没有清单。 */
export function wakeQueueKey(target: NoticeSender): string | null {
  const id = targetId(target);
  return id === null ? null : `${target.kind}-${createHash("sha256").update(id).digest("hex").slice(0, 40)}`;
}

export function wakeQueueDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(ocsHome(env), "wake-queue");
}
const KEY_RE = /^[a-z]+-[0-9a-f]{40}$/;
const filePath = (key: string, env: NodeJS.ProcessEnv) => join(wakeQueueDir(env), `${key}.json`);
const beatPath = (key: string, env: NodeJS.ProcessEnv) => join(wakeQueueDir(env), `${key}.beat`);

function isQueued(value: unknown): value is QueuedWake {
  const v = value as Partial<QueuedWake> | null;
  return typeof v === "object" && v !== null && typeof v.channel === "string" && CHANNEL_RE.test(v.channel) &&
    Number.isInteger(v.seq) && v.seq! > 0 && typeof v.from === "string" && (v.level === "result" || v.level === "fyi") &&
    (v.lang === "en" || v.lang === "zh") && typeof v.at === "number" && typeof v.due === "number";
}

export function loadWakeQueue(key: string, env: NodeJS.ProcessEnv = process.env): WakeQueue | null {
  if (!KEY_RE.test(key)) return null;
  try {
    const q = JSON.parse(readFileSync(filePath(key, env), "utf8")) as WakeQueue;
    if (q.v !== 1 || wakeQueueKey(q.target) !== key || !Array.isArray(q.pending) || !Array.isArray(q.inflight)) return null;
    return { ...q, pending: q.pending.filter(isQueued), inflight: q.inflight.map((b) => ({ ...b, items: b.items.filter(isQueued) })) };
  } catch {
    return null;
  }
}

/** 锁内读改写。返回 null = 清空后删文件。 */
function update<T>(key: string, env: NodeJS.ProcessEnv, fn: (queue: WakeQueue | null) => { queue: WakeQueue | null; value: T }): T {
  mkdirSync(wakeQueueDir(env), { recursive: true, mode: 0o700 });
  const unlock = acquireLock(`${filePath(key, env)}.lock`, env);
  try {
    const { queue, value } = fn(loadWakeQueue(key, env));
    if (queue === null || (queue.pending.length === 0 && queue.inflight.length === 0)) {
      try { unlinkSync(filePath(key, env)); } catch { /* none */ }
    } else {
      const tmp = `${filePath(key, env)}.${process.pid}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(queue), { mode: 0o600 });
      renameSync(tmp, filePath(key, env));
    }
    return value;
  } finally {
    unlock();
  }
}

const same = (a: Pick<QueuedWake, "channel" | "seq">, b: Pick<QueuedWake, "channel" | "seq">) => a.channel === b.channel && a.seq === b.seq;

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** 半路死掉的批次变成「可能已经通知过」；太老的不再提醒。 */
function tidy(queue: WakeQueue, now: number): WakeQueue {
  const lost = queue.inflight.filter((b) => !pidAlive(b.pid) || now - b.at > INFLIGHT_STALE_MS);
  const pending = [...queue.pending];
  for (const item of lost.flatMap((b) => b.items)) if (!pending.some((p) => same(p, item))) pending.push({ ...item, passive: "maybe" });
  return { ...queue, pending: pending.filter((p) => now - p.at < MAX_AGE_MS), inflight: queue.inflight.filter((b) => !lost.includes(b)) };
}

let watcherCommand: string[] | null = null;
/** cli 启动时登记怎么把自己再跑一遍。 */
export function setWakeQueueCommand(command: string[]): void { watcherCommand = command; }

/** 接收方自己跑 ocs 时也会派等待器：它的会话身份不能带过去，否则被当成「自己叫醒自己」跳过。 */
export const SESSION_ENV_KEYS = [
  "GROK_SESSION_ID",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_TRAJECTORY_ID",
  "ANTIGRAVITY_SOURCE_METADATA",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CSRF_TOKEN",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CODEX_THREAD_ID",
  "OCS_NAME",
  "OCS_PI_SESSION_ID",
  "PI_SESSION_ID",
  "OCS_OPENCODE_SESSION_ID",
  "OPENCODE_SESSION_ID",
  "HERMES_SESSION_ID",
  "HERMES_SESSION_SOURCE",
  "AGENT_HOST",
  "AGENT_SESSION_ID",
];

export type SpawnWatcher = (key: string, env: NodeJS.ProcessEnv) => void;
const spawnWatcher: SpawnWatcher = (key, env) => {
  if (watcherCommand === null) throw new Error("wake queue watcher command not configured");
  const clean = { ...env };
  for (const name of SESSION_ENV_KEYS) delete clean[name];
  const [cmd, ...args] = watcherCommand;
  const child = spawnDetached(cmd!, [...args, WAKE_QUEUE_COMMAND, key], { stdio: "ignore", env: clean });
  child.on("error", () => {});
  child.unref();
};

function beat(key: string, env: NodeJS.ProcessEnv): void {
  const now = new Date();
  try { utimesSync(beatPath(key, env), now, now); } catch {
    try { writeFileSync(beatPath(key, env), "", { mode: 0o600 }); } catch { /* 多派一个等待器而已，取批次有锁 */ }
  }
}

function watcherAlive(key: string, env: NodeJS.ProcessEnv, now: number): boolean {
  try { return now - statSync(beatPath(key, env)).mtimeMs < BEAT_STALE_MS; } catch { return false; }
}

/** 锁内调用：有会自己触发的条目、又没有活着的等待器，就派一个。 */
function ensureWatcher(key: string, queue: WakeQueue, env: NodeJS.ProcessEnv, now: number, spawn: SpawnWatcher): void {
  if (!queue.pending.some((p) => p.passive === undefined) || watcherAlive(key, env, now)) return;
  beat(key, env);
  try { spawn(key, env); } catch (error) {
    try { unlinkSync(beatPath(key, env)); } catch { /* none */ }
    throw error;
  }
}

function waitMs(item: Pick<QueuedWake, "level" | "low">, env: NodeJS.ProcessEnv): number {
  const [name, standard] = item.low === true ? [LOW_WAIT_MS_ENV, LOW_WAIT_MS] as const
    : item.level === "fyi" ? [FYI_WAIT_MS_ENV, FYI_WAIT_MS] as const : [RESULT_WAIT_MS_ENV, RESULT_WAIT_MS] as const;
  const raw = Number(env[name]);
  return Number.isInteger(raw) && raw > 0 ? raw : standard;
}

/**
 * 进清单并保证有人到点来发。返回最多等多久；null = 排不了（没有会话 id、等待器派不出去），
 * 调用方立刻照常叫醒。
 */
export function enqueueWake(target: NoticeSender, item: Omit<QueuedWake, "at" | "due">, env: NodeJS.ProcessEnv = process.env, spawn: SpawnWatcher = spawnWatcher): number | null {
  const key = wakeQueueKey(target);
  if (key === null) return null;
  const now = Date.now();
  const wait = waitMs(item, env);
  return update(key, env, (existing) => {
    const queue = tidy(existing ?? { v: 1, target, pending: [], inflight: [] }, now);
    const next: WakeQueue = { v: 1, target, pending: queue.pending, inflight: queue.inflight };
    if (!next.pending.some((p) => same(p, item))) next.pending = [...next.pending, { ...item, at: now, due: now + wait }];
    try {
      ensureWatcher(key, next, env, now, spawn);
    } catch {
      return { queue: { ...next, pending: next.pending.filter((p) => !same(p, item)) }, value: null };
    }
    return { queue: next, value: wait };
  });
}

function seenSource(target: NoticeSender): SeenSource | null {
  if (target.kind === "claude") return target.sessionId === null ? null : { kind: "claude", sessionId: target.sessionId };
  if (target.kind === "codex") return { kind: "codex", threadId: target.threadId };
  return target.kind === "pi" ? { kind: "pi", sessionId: target.sessionId } : null;
}

/** 接收方已经读过的（读游标，或它自己的会话记录里已经有这条）。日志里没有的也不用再提。 */
function unreadOnly(target: NoticeSender, items: readonly QueuedWake[], env: NodeJS.ProcessEnv, had: QueuedWake[] = []): QueuedWake[] {
  if (items.length === 0) return [];
  const id = targetId(target)!;
  const seen = seenWakes(seenSource(target), env);
  const names = [id, ...(target.kind === "claude" ? [target.name] : []),
    ...listOcsNames(env).filter((n) => n.kind === target.kind && n.id.toLowerCase() === id.toLowerCase()).map((n) => n.name)];
  const logs = new Map<string, RoutedOcsMessage[]>();
  return items.filter((item) => {
    if (seen.has(seenKey(item.channel, item.seq))) { had.push(item); return false; }
    let log = logs.get(item.channel);
    if (log === undefined) logs.set(item.channel, log = readRoutedMessages(item.channel, { env }));
    const message = log.find((m) => m.seq === item.seq);
    if (message === undefined) return false;
    const consumers = message.to_identity === undefined ? names : [...names, identityCursorConsumer(message.to_identity)];
    const read = consumers.some((c) => { try { return loadCursor(item.channel, c, env) >= item.seq; } catch { return false; } });
    if (read) had.push(item);
    return !read;
  });
}

export interface TakenWakes { key: string; id: string; at: number; target: NoticeSender; items: QueuedWake[] }

/** 要紧的在前：结果、仅供知晓、不急的、只提一句的；同级按时间。 */
const rank = (item: QueuedWake) => (item.passive === "maybe" ? 3 : item.low === true ? 2 : item.level === "result" ? 0 : 1);

/** 取走等着的全部消息。取走之后必须 settleWakes。`ready` 在锁内决定现在取不取。 */
export function takeWakes(target: NoticeSender, env: NodeJS.ProcessEnv = process.env, ready: (pending: readonly QueuedWake[]) => boolean = () => true): TakenWakes | null {
  const key = wakeQueueKey(target);
  // 绝大多数叫醒没有清单：不建目录、不加锁。
  if (key === null || loadWakeQueue(key, env) === null) return null;
  const now = Date.now();
  const had: QueuedWake[] = [];
  const taken = update<TakenWakes | null>(key, env, (existing) => {
    if (existing === null) return { queue: null, value: null };
    const queue = tidy(existing, now);
    const items = unreadOnly(target, queue.pending, env, had).sort((a, b) => rank(a) - rank(b) || a.at - b.at);
    if (items.length === 0 || !ready(items)) return { queue: { ...queue, pending: items }, value: null };
    const id = randomUUID();
    return {
      queue: { ...queue, pending: [], inflight: [...queue.inflight, { id, at: now, pid: process.pid, items }] },
      value: { key, id, at: now, target, items },
    };
  });
  // 不用再叫醒了，但发送方仍然要能查到它的去向（#172）。
  for (const item of had) try {
    appendReceipt({ channel: item.channel, seq: item.seq, to: targetLabel(target), status: "accepted", detail: ALREADY_HAD, env });
  } catch { /* 只是展示信息 */ }
  return taken;
}

/** sent：发出去了；failed：确定没发出去，放回来重试；unknown：可能到了，不再单独发。 */
export function settleWakes(taken: TakenWakes, outcome: "sent" | "failed" | "unknown", env: NodeJS.ProcessEnv = process.env, spawn: SpawnWatcher = spawnWatcher): void {
  const now = Date.now();
  update(taken.key, env, (existing) => {
    const queue = existing ?? { v: 1 as const, target: taken.target, pending: [], inflight: [] };
    // 太久没结算、已经被别人按「结果不明」处理过：以那边为准。
    if (!queue.inflight.some((b) => b.id === taken.id)) return { queue, value: undefined };
    const back = outcome === "sent" ? [] : taken.items.map((item): QueuedWake => {
      if (outcome === "unknown") return { ...item, passive: "maybe" };
      if (item.passive !== undefined) return item;
      const attempts = (item.attempts ?? 0) + 1;
      return { ...item, attempts, due: now + 30_000 * 2 ** (attempts - 1), ...(attempts >= MAX_ATTEMPTS ? { passive: "failed" as const } : {}) };
    });
    const next = { ...queue, inflight: queue.inflight.filter((b) => b.id !== taken.id), pending: [...queue.pending, ...back] };
    try { ensureWatcher(taken.key, next, env, now, spawn); } catch { /* 下一次发消息或 who / inbox 再派 */ }
    return { queue: next, value: undefined };
  });
}

/** 一条消息此刻在哪些接收方的清单里（只读，给 `ocs delivery`）。 */
export function queuedAt(channel: string, seq: number, env: NodeJS.ProcessEnv = process.env): Array<{ to: string; state: "waiting" | "sending" | "unknown"; due?: number }> {
  let files: string[];
  try { files = readdirSync(wakeQueueDir(env)); } catch { return []; }
  return files.filter((f) => f.endsWith(".json")).flatMap((f): Array<{ to: string; state: "waiting" | "sending" | "unknown"; due?: number }> => {
    const kept = loadWakeQueue(f.slice(0, -5), env);
    if (kept === null) return [];
    const q = tidy(kept, Date.now());
    const to = targetLabel(q.target), at = { channel, seq };
    if (q.inflight.some((b) => b.items.some((i) => same(i, at)))) return [{ to, state: "sending" as const }];
    const item = q.pending.find((p) => same(p, at));
    if (item === undefined) return [];
    return [item.passive === "maybe" ? { to, state: "unknown" as const } : { to, state: "waiting" as const, ...(item.passive === undefined ? { due: item.due } : {}) }];
  });
}

/** 清单条目 + 日志正文 → 一起到的消息。 */
export function alsoMessages(items: readonly QueuedWake[], env: NodeJS.ProcessEnv = process.env): AlsoMessage[] {
  const logs = new Map<string, RoutedOcsMessage[]>();
  return items.flatMap((item) => {
    let log = logs.get(item.channel);
    if (log === undefined) logs.set(item.channel, log = readRoutedMessages(item.channel, { env }));
    const message = log.find((m) => m.seq === item.seq);
    return message === undefined ? [] : [{
      channel: item.channel, seq: item.seq, from: item.from, body: message.body,
      ...(item.low !== true ? { level: item.level } : message.level === undefined ? {} : { level: message.level }),
      ...(message.priority === undefined ? {} : { priority: message.priority }),
      ...(item.replyTo === undefined ? {} : { replyTo: item.replyTo }),
      ...(item.dmReplyTarget === undefined ? {} : { dmReplyTarget: item.dmReplyTarget }),
      ...(item.passive === "maybe" ? { maybe: true } : {}),
    }];
  });
}

/** 目标此刻忙不忙、在不在。查不出忙闲的宿主按空闲算（它们自己会排队）；在不在由投递时报。 */
export async function wakeTargetState(target: NoticeSender, env: NodeJS.ProcessEnv = process.env): Promise<TargetState> {
  if (target.kind === "claude") {
    const session = listNativeSessions(env).find((s) => s.sessionId === target.sessionId);
    return session === undefined ? "gone" : session.status === "busy" || session.status === "waiting" ? "busy" : "idle";
  }
  if (target.kind === "codex") {
    if (codexThreadLivePid(target.threadId, env) === null) {
      await primeCodexDaemon(env);
      if (codexThreadLivePid(target.threadId, env) === null) return "gone";
    }
    return codexThreadBusy(target.threadId, env) ? "busy" : "idle";
  }
  if (target.kind === "pi") return listPiSessions(env).some((s) => s.session_id.toLowerCase() === target.sessionId.toLowerCase()) ? "idle" : "gone";
  if (target.kind === "opencode") return listOpenCodeSessions(env).some((s) => s.session_id === target.sessionId) ? "idle" : "gone";
  return "idle";
}

/** who / inbox / spawned 顺手检查：过了点还没人发的，补派等待器。绝不让这些命令失败。 */
export function kickWakeQueues(env: NodeJS.ProcessEnv = process.env, spawn: SpawnWatcher = spawnWatcher): number {
  let files: string[];
  try { files = readdirSync(wakeQueueDir(env)); } catch { return 0; }
  let kicked = 0;
  const now = Date.now();
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const key = file.slice(0, -5);
    const overdue = (q: WakeQueue | null) => q !== null && (q.retryAt ?? 0) <= now && !watcherAlive(key, env, now) &&
      q.pending.some((p) => p.passive === undefined && p.due <= now);
    try {
      if (!overdue(loadWakeQueue(key, env))) continue;
      update(key, env, (queue) => {
        if (overdue(queue)) { ensureWatcher(key, queue!, env, now, spawn); kicked++; }
        return { queue, value: undefined };
      });
    } catch { /* 只是提醒，下次再说 */ }
  }
  return kicked;
}

export interface WakeQueueWatchOptions {
  env?: NodeJS.ProcessEnv;
  pollMs?: number;
  /** 把取走的一批合成一条发出去。 */
  deliver: (taken: TakenWakes) => Promise<"sent" | "failed" | "unknown">;
  state?: (target: NoticeSender, env: NodeJS.ProcessEnv) => Promise<TargetState>;
}

/** 等待器主循环（`ocs _wake-queue <key>`）：结果等对方空闲或到点，仅供知晓等到点；一次发完，清空就退出。 */
export async function runWakeQueue(key: string, options: WakeQueueWatchOptions): Promise<void> {
  const env = options.env ?? process.env;
  const raw = Number(env[POLL_MS_ENV]);
  const pollMs = options.pollMs ?? (Number.isInteger(raw) && raw >= 10 ? raw : 2000);
  const state = options.state ?? wakeTargetState;
  if (!KEY_RE.test(key)) return;
  let gone = 0;
  let slow = false;
  for (;;) {
    beat(key, env);
    // 退出和「有人往里加」用同一把锁：删掉心跳之后进来的那条会看到没有等待器，自己再派一个。
    const target = update(key, env, (queue) => {
      const next = queue === null ? null : tidy(queue, Date.now());
      const active = next !== null && next.pending.some((p) => p.passive === undefined);
      if (!active) try { unlinkSync(beatPath(key, env)); } catch { /* none */ }
      // 只剩不急的：可能要等很久，看得稀一点。
      slow = active && next!.pending.every((p) => p.passive !== undefined || p.low === true);
      return { queue: next, value: active ? next!.target : null };
    });
    if (target === null) return;
    const now = await state(target, env);
    if (now === "gone") {
      if (++gone >= GONE_CONFIRMATIONS) {
        // 消息都在频道日志里；它回来以后，下一次有人发消息或跑 who / inbox 再接着发。
        update(key, env, (queue) => {
          try { unlinkSync(beatPath(key, env)); } catch { /* none */ }
          return { queue: queue === null ? null : { ...queue, retryAt: Date.now() + GONE_RETRY_MS }, value: undefined };
        });
        return;
      }
    } else {
      gone = 0;
      const taken = takeWakes(target, env, (pending) => pending.some((p) => p.passive === undefined &&
        (p.due <= Date.now() || (p.level === "result" && now === "idle" && p.attempts === undefined))));
      if (taken !== null) {
        let outcome: "sent" | "failed" | "unknown" = "unknown";
        try { outcome = await options.deliver(taken); } finally { settleWakes(taken, outcome, env, () => {}); }
        continue;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, slow ? pollMs * 4 : pollMs));
  }
}
