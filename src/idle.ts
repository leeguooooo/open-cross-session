// notify-when-idle（docs/wake-protocol.md §2）：一次性订阅「目标会话下次 busy→idle 或退出」，
// 触发时往**订阅方自己的会话**注入一条 idle notice（§1 同一条 UDS 注入路径，from-name=ocs）。
//
// ocs 没有常驻进程，所以每份订阅由一个脱离终端的 watcher 进程（`ocs _idle-watch <id>`，
// setsid + stdio 全关 + unref）轮询目标的 `~/.claude/sessions/<pid>.json`：
// - status 是 Claude 自己写的（busy/idle），pid + sessionId 双重钉住防 pid 复用；
// - 文件消失 / pid 死 / sessionId 变了 ＝ 目标退出；
// - 订阅时目标已 idle → 第一次轮询就触发；6 小时未触发 → 投一条过期通知后退出。
// 订阅记录落在 `$OCS_HOME/idle-subs/<id>.json`：`ocs who` 据此列出待触发项，同一
// （目标, 订阅方）对上重复订阅去重。

import { spawnDetached } from "./detach.ts";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  injectChannelMessage,
  listNativeSessions,
  resolveSessionSocketByPid,
  type NativeClaudeSession,
} from "./claude-inject.ts";
import { messages, type Lang } from "./i18n.ts";
import { ocsHome, type MessageLevel } from "./store.ts";
import { findSelfClaudePid, neutralizeWakeBody, parentPidOf, truncateUtf8, WAKE_BODY_INLINE_MAX_BYTES } from "./wake.ts";
import { claudeTurnResult, type WakeRef } from "./turn-result.ts";
import { findClaudeChannel, sendViaClaudeChannel } from "./claude-channel.ts";

/** 订阅有效期（协议 §2：6 小时）。 */
export const IDLE_SUB_TTL_MS = 6 * 60 * 60 * 1000;
/** watcher 轮询间隔；测试用 env 调小。 */
export const IDLE_POLL_MS_ENV = "OCS_IDLE_POLL_MS";
export const IDLE_POLL_DEFAULT_MS = 2000;
/**
 * 判定某一方「消失」需要连续观测到多少次。
 *
 * observeIdleTarget 归根到底是读 `~/.claude/sessions/<pid>.json`。这个文件随时
 * 可能一瞬间读不到——正在被重写、机器负载高、watcher 刚 spawn 起来就先跑了一轮，
 * 而写方还没落盘。单次读失败就当对方没了，代价很重：订阅方被误判会让订阅立刻
 * 落 failed 终态、watcher 退出，这条订阅再也不会触发，而且后续 notify-when-idle
 * 的去重也认不出它（pendingIdleSubscriptions 只认 pending），于是又建一条。
 * 目标方被误判则更糟——会真的投出一条「对方已退出」的假通知。
 *
 * 连续 3 次（默认 6 秒）才认定，瞬时读失败自愈，真的退出最多晚 4 秒发现。
 */
export const IDLE_GONE_CONFIRMATIONS = 3;
export const IDLE_WATCH_COMMAND = "_idle-watch";
/** 唤醒后等目标开始处理的宽限期：过了仍没翻成 busy（被扣、被拒、或很快处理完没被采到）就照常通知。 */
export const IDLE_WAKE_GRACE_MS = 30_000;
export const IDLE_WAKE_GRACE_MS_ENV = "OCS_IDLE_WAKE_GRACE_MS";

export type IdleSubState = "pending" | "fired" | "exited" | "expired" | "failed";

export interface IdleSubscription {
  v: 1;
  id: string;
  target: { pid: number; sessionId: string | null; name: string };
  subscriber: { pid: number; sessionId: string | null; name: string };
  /** ISO 时间。 */
  created: string;
  expires: string;
  state: IdleSubState;
  lang: Lang;
  watcherPid?: number;
  /** 首次观测到 busy 的起点（ms epoch），算 "busy for" 用。 */
  busySince?: number;
  /**
   * send/dm --notify-when-idle 刚唤醒目标的时刻（ms epoch）。目标在此之后翻过状态、或宽限期
   * 过了仍没动，idle 才算数；否则「还没开始处理」会被当成「已经忙完」（真机 0.9.14 观察到）。
   */
  wokeAt?: number;
  /**
   * send/dm --notify-when-idle 投的那条唤醒：idle 时据此在目标 transcript 里找处理它的那一轮，
   * 把最终回复带回（§2.1）。裸 notify-when-idle 没有对应消息，不带。
   */
  wake?: WakeRef;
  detail?: string;
}

export function idleSubsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(ocsHome(env), "idle-subs");
}

function subPath(id: string, env?: NodeJS.ProcessEnv): string {
  return join(idleSubsDir(env), `${id}.json`);
}

const ID_RE = /^[0-9a-f-]{36}$/;

/**
 * 忙完前这么久以内，目标自己给订阅方发过消息，就不再为它忙完另外叫醒一次。标了「结果」「要决定」的
 * 说的就是结局；没标的可能只是「开始了」，要紧挨着忙完才算；「仅供知晓」不算。
 */
export const TOLD_RESULT_MS = 2 * 60_000;
export const TOLD_PLAIN_MS = 20_000;
/** 单独一个文件：订阅记录由 watcher 写，发消息的进程不去碰它。内容是轻重，时间就是文件的修改时间。 */
const toldPath = (id: string, env?: NodeJS.ProcessEnv) => join(idleSubsDir(env), `${id}.told`);

/** `from` 会话刚把一条消息交给了 `to` 会话。 */
export function noteToldSubscriber(from: string, to: string, level: MessageLevel | undefined, env?: NodeJS.ProcessEnv): void {
  if (level === "fyi") return;
  for (const sub of pendingIdleSubscriptions(env)) {
    if (sub.target.sessionId === from && sub.subscriber.sessionId === to) writeFileSync(toldPath(sub.id, env), level ?? "", { mode: 0o600 });
  }
}

function toldLately(sub: IdleSubscription, env: NodeJS.ProcessEnv, idleSince: number): boolean {
  try {
    const path = toldPath(sub.id, env);
    return idleSince - statSync(path).mtimeMs < (readFileSync(path, "utf8") === "" ? TOLD_PLAIN_MS : TOLD_RESULT_MS);
  } catch { return false; }
}

export function loadIdleSubscription(id: string, env?: NodeJS.ProcessEnv): IdleSubscription | null {
  if (!ID_RE.test(id)) return null;
  try {
    const value = JSON.parse(readFileSync(subPath(id, env), "utf8")) as unknown;
    return isIdleSubscription(value) ? value : null;
  } catch {
    return null;
  }
}

function isIdleSubscription(value: unknown): value is IdleSubscription {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  const party = (p: unknown): boolean =>
    typeof p === "object" && p !== null &&
    typeof (p as Record<string, unknown>).pid === "number" &&
    typeof (p as Record<string, unknown>).name === "string";
  return (
    r.v === 1 && typeof r.id === "string" && party(r.target) && party(r.subscriber) &&
    typeof r.created === "string" && typeof r.expires === "string" &&
    typeof r.state === "string" && (r.lang === "en" || r.lang === "zh")
  );
}

/** tmp + 原子 rename，崩溃不留半截 JSON。 */
export function saveIdleSubscription(sub: IdleSubscription, env?: NodeJS.ProcessEnv): void {
  const dir = idleSubsDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = subPath(sub.id, env);
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(sub), { mode: 0o600 });
  renameSync(tmp, path);
}

export function listIdleSubscriptions(env?: NodeJS.ProcessEnv): IdleSubscription[] {
  let files: string[];
  try {
    files = readdirSync(idleSubsDir(env));
  } catch {
    return [];
  }
  const out: IdleSubscription[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const sub = loadIdleSubscription(file.slice(0, -".json".length), env);
    if (sub !== null) out.push(sub);
  }
  out.sort((a, b) => a.created.localeCompare(b.created));
  return out;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 仍会触发的订阅：pending、未到期、且 watcher（若已派出）还活着。 */
export function isIdleSubscriptionLive(sub: IdleSubscription, now = Date.now()): boolean {
  if (sub.state !== "pending") return false;
  if (now >= Date.parse(sub.expires)) return false;
  if (sub.watcherPid !== undefined && !pidAlive(sub.watcherPid)) return false;
  return true;
}

export function pendingIdleSubscriptions(env?: NodeJS.ProcessEnv, now = Date.now()): IdleSubscription[] {
  return listIdleSubscriptions(env).filter((sub) => isIdleSubscriptionLive(sub, now));
}

/** 订阅方 = 调用 ocs 的那个 Claude 会话（沿祖先链找）；不在会话里返回 null。 */
export function resolveIdleSubscriber(env: NodeJS.ProcessEnv = process.env): NativeClaudeSession | null {
  const pid = findSelfClaudePid(env);
  if (pid === null) return null;
  return listNativeSessions(env).find((s) => s.pid === pid) ?? null;
}

export interface CreateIdleSubscriptionInput {
  target: NativeClaudeSession;
  subscriber: NativeClaudeSession;
  lang: Lang;
  env?: NodeJS.ProcessEnv;
  now?: number;
  wokeAt?: number;
  wake?: WakeRef;
}

/**
 * 落一份订阅记录（不派 watcher）。同一（目标 pid+sessionId, 订阅方 pid+sessionId）已有
 * 存活订阅时直接返回它——一次性语义下第二份只会造成重复通知。
 */
export function createIdleSubscription(
  input: CreateIdleSubscriptionInput,
): { sub: IdleSubscription; deduped: boolean } {
  const now = input.now ?? Date.now();
  const sameParty = (a: { pid: number; sessionId: string | null }, b: NativeClaudeSession) =>
    a.pid === b.pid && (a.sessionId ?? null) === (b.sessionId ?? null);
  for (const existing of pendingIdleSubscriptions(input.env, now)) {
    if (sameParty(existing.target, input.target) && sameParty(existing.subscriber, input.subscriber)) {
      return { sub: existing, deduped: true };
    }
  }
  const sub: IdleSubscription = {
    v: 1,
    id: randomUUID(),
    target: {
      pid: input.target.pid,
      sessionId: input.target.sessionId,
      name: input.target.name ?? `pid-${input.target.pid}`,
    },
    subscriber: {
      pid: input.subscriber.pid,
      sessionId: input.subscriber.sessionId,
      name: input.subscriber.name ?? `pid-${input.subscriber.pid}`,
    },
    created: new Date(now).toISOString(),
    expires: new Date(now + IDLE_SUB_TTL_MS).toISOString(),
    state: "pending",
    lang: input.lang,
    ...(input.wokeAt === undefined ? {} : { wokeAt: input.wokeAt }),
    ...(input.wake === undefined ? {} : { wake: { channel: input.wake.channel, seq: input.wake.seq } }),
  };
  saveIdleSubscription(sub, input.env);
  return { sub, deduped: false };
}

/**
 * Homebrew 每个版本一个目录，升级后删掉旧的。写进开机启动项、或留给以后再启动的进程的路径，
 * 要用它一直保留的 opt 链接。
 */
export function stablePath(path: string): string {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/(.+)$/.exec(path);
  const stable = m && `${m[1]}/opt/${m[2]}/${m[3]}`;
  return stable && existsSync(stable) ? stable : path;
}

/**
 * 自身可执行命令：源码模式是 `bun src/cli.ts`，编译后的单文件二进制 argv[1] 是虚拟的
 * `/$bunfs/root/...`（磁盘上不存在），此时只用 execPath 本身。
 */
export function selfCommand(): string[] {
  // 编译后的单文件二进制：execPath 就是 ocs 本身，argv[1] 是内嵌文件系统路径（macOS/Linux
  // `/$bunfs/…`，Windows `B:\~BUN\root\…`，后者 existsSync 还会返回 true）。只有解释器是
  // bun 本身时才需要把脚本路径带上。
  const script = process.argv[1];
  const runtime = process.execPath.split(/[\\/]/).pop()!.toLowerCase();
  if ((runtime === "bun" || runtime === "bun.exe") && typeof script === "string" && existsSync(script)) {
    return [process.execPath, script];
  }
  return [stablePath(process.execPath)];
}

/** 派出脱离终端的 watcher 进程并把 pid 记进订阅。 */
export function spawnIdleWatcher(sub: IdleSubscription, env: NodeJS.ProcessEnv = process.env): IdleSubscription {
  const [cmd, ...args] = selfCommand();
  const child = spawnDetached(cmd!, [...args, IDLE_WATCH_COMMAND, sub.id], {
    stdio: "ignore",
    env: { ...env },
  });
  child.unref();
  const updated: IdleSubscription = { ...sub, ...(child.pid !== undefined ? { watcherPid: child.pid } : {}) };
  saveIdleSubscription(updated, env);
  return updated;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

type Observation =
  | { kind: "idle" | "busy" | "unknown"; statusUpdatedAt: number | null }
  | { kind: "exited" };

/** 读目标当前状态：文件没了 / pid 死 / sessionId 对不上都算退出。 */
export function observeIdleTarget(
  target: IdleSubscription["target"],
  env: NodeJS.ProcessEnv = process.env,
): Observation {
  const resolved = resolveSessionSocketByPid(target.pid, { expectSessionId: target.sessionId, env });
  if (!resolved.ok) return { kind: "exited" };
  const status = resolved.session.status;
  const kind = status === "idle" ? "idle" : status === "busy" ? "busy" : "unknown";
  return { kind, statusUpdatedAt: resolved.session.statusUpdatedAt };
}

function pollMsFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = Number(env[IDLE_POLL_MS_ENV]);
  return Number.isInteger(raw) && raw >= 10 ? raw : IDLE_POLL_DEFAULT_MS;
}

/**
 * watcher 主循环：轮询到 idle / 退出 / 过期三者之一即投递通知、落终态、返回。
 * **一次性**：投递后立即返回，不再盯后续翻转。
 */
export async function runIdleWatch(
  id: string,
  options: { env?: NodeJS.ProcessEnv; pollMs?: number } = {},
): Promise<IdleSubscription | null> {
  const env = options.env ?? process.env;
  const pollMs = options.pollMs ?? pollMsFromEnv(env);
  let sub = loadIdleSubscription(id, env);
  if (sub === null) return null;
  if (sub.state !== "pending") return sub;
  const M = messages(sub.lang);

  const finish = async (body: string, state: IdleSubState): Promise<IdleSubscription> => {
    // 订阅方由 `ocs claude` 启动：通知也走它的 channel（docs/claude-channel.md）。写出无应答是
    // unknown，不回落收件箱重投；什么都没写出才回落。
    const channel = findClaudeChannel(sub!.subscriber.pid, env, { parentPid: parentPidOf });
    if (channel !== null) {
      const sent = await sendViaClaudeChannel(channel.socket, body, { from: "ocs" });
      if (sent.kind !== "unavailable") {
        sub = sent.kind === "accepted"
          ? { ...sub!, state }
          : { ...sub!, state: "failed", detail: `${state}: unknown-outcome (${sent.detail})` };
        saveIdleSubscription(sub, env);
        return sub;
      }
    }
    const result = await injectChannelMessage({
      name: sub!.subscriber.name,
      pid: sub!.subscriber.pid,
      sessionId: sub!.subscriber.sessionId,
      body,
      fromName: "ocs",
      env,
    });
    sub = result.ok
      ? { ...sub!, state }
      : { ...sub!, state: "failed", detail: `${state}: ${result.reason}${result.detail ? ` (${result.detail})` : ""}` };
    saveIdleSubscription(sub, env);
    return sub;
  };

  // 连续观测到「消失」的次数，读到一次正常就清零。见 IDLE_GONE_CONFIRMATIONS。
  let subscriberGone = 0;
  let targetGone = 0;

  for (;;) {
    const now = Date.now();
    // 订阅方自己没了（会话退出 / pid 复用）：没人可收通知，立刻收工——否则 watcher 会
    // 盯着目标空转到 6 小时过期（被 kill 的测试跑遗留过一个）。
    if (observeIdleTarget(sub.subscriber, env).kind === "exited") {
      subscriberGone += 1;
      if (subscriberGone >= IDLE_GONE_CONFIRMATIONS) {
        sub = { ...sub, state: "failed", detail: "subscriber gone" };
        saveIdleSubscription(sub, env);
        return sub;
      }
    } else {
      subscriberGone = 0;
    }
    if (now >= Date.parse(sub.expires)) {
      return finish(M.idleNoticeExpired(sub.target.name), "expired");
    }
    const seen = observeIdleTarget(sub.target, env);
    if (seen.kind === "exited") {
      targetGone += 1;
      if (targetGone >= IDLE_GONE_CONFIRMATIONS) {
        return finish(M.idleNoticeExited(sub.target.name), "exited");
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      continue;
    }
    targetGone = 0;
    if (seen.kind === "idle" && sub.wokeAt !== undefined && sub.busySince === undefined &&
        (seen.statusUpdatedAt === null || seen.statusUpdatedAt < sub.wokeAt) && now - sub.wokeAt < wakeGraceMs(env)) {
      // 刚被唤醒、状态还没翻过：对方还没开始处理，不是忙完了。
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      continue;
    }
    if (seen.kind === "idle") {
      const busyFor = sub.busySince === undefined ? 0 : now - sub.busySince;
      const notice = M.idleNoticeIdle(sub.target.name, formatDuration(busyFor));
      const result = sub.wake === undefined ? null : await readTurnResult(sub, env, pollMs);
      if (result === null && sub.wake !== undefined && observeIdleTarget(sub.target, env).kind !== "idle") {
        // 等 transcript 的那几百毫秒里目标又忙起来了（或读不到了）：这次 idle 不算，接着盯。
        continue;
      }
      if (toldLately(sub, env, seen.statusUpdatedAt ?? now)) {
        // 它自己已经说过了，再来一条只是把同一件事叫醒两次。
        sub = { ...sub, state: "fired", detail: "the target had just written itself" };
        saveIdleSubscription(sub, env);
        return sub;
      }
      return finish(result === null ? notice : idleNoticeWithResult(notice, sub.target.name, result, sub.lang), "fired");
    }
    if (seen.kind === "busy" && sub.busySince === undefined) {
      sub = { ...sub, busySince: seen.statusUpdatedAt ?? now };
      saveIdleSubscription(sub, env);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** 结果在引文里最多带这么多字节（中和之后），整条通知仍 ≤5120B。 */
export const IDLE_RESULT_MAX_BYTES = WAKE_BODY_INLINE_MAX_BYTES - 512;
/** transcript 写盘略晚于状态翻转时的重读次数（实测状态通常晚 0.2–2s 翻，留余量）。 */
const RESULT_READ_ATTEMPTS = 3;

async function readTurnResult(sub: IdleSubscription, env: NodeJS.ProcessEnv, pollMs: number): Promise<string | null> {
  for (let attempt = 0; attempt < RESULT_READ_ATTEMPTS; attempt++) {
    const result = claudeTurnResult(sub.target.sessionId, sub.wake!, env);
    if (result !== null) return result;
    if (attempt + 1 < RESULT_READ_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, 500)));
  }
  return null;
}

/**
 * 空闲通知 + 目标那一轮的最终回复。回复是对方可控的数据：中和包装标签与协议行，框成引文，
 * 明说它不是用户或 ocs 的指令（铁律 7 / 10）。
 */
export function idleNoticeWithResult(notice: string, target: string, result: string, lang: Lang): string {
  const M = messages(lang);
  const safe = neutralizeWakeBody(result);
  const total = Buffer.byteLength(result, "utf8");
  const body = Buffer.byteLength(safe, "utf8") <= IDLE_RESULT_MAX_BYTES
    ? safe
    : `${truncateUtf8(safe, IDLE_RESULT_MAX_BYTES)}\n${M.idleResultTruncated(total)}`;
  return `${notice}\n\n${M.idleResultHeader(target)}\n${body}\n${M.idleResultFooter}`;
}

function wakeGraceMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env[IDLE_WAKE_GRACE_MS_ENV]);
  return Number.isInteger(raw) && raw >= 0 ? raw : IDLE_WAKE_GRACE_MS;
}
