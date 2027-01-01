// 唤醒：把「频道有新消息」连同正文注入目标 Claude 会话（docs/wake-protocol.md §1）。
//
// 载荷从 v0.3.0 起带正文：正文是 cross-session-message 包装**里面的数据**，包装标签本身
// 已把它标成跨会话内容（接收端按「Message from X」呈现，不当指令）；4096 字节的正文
// 上限把注入帧钉在可控范围（超过只内联前 512 字节 + 总字节数 + 读线程命令），整条 note
// 恒 ≤5120 字节。这与 Claude Code 内置 SendMessage 的「正文直达」对齐——过去只投一条
// 「去跑 ocs read」的指针，收件方要多跑一跳才拿到正文，回复命令还得手拼。
// 送达语义同上游：ok:true 只代表帧进了收件箱 socket，接收端 crossSessionInbound
// 默认 hold（5 分钟无人 Deliver 即丢）。`ocs doctor` 负责引导用户把它设为 accept。
// v0.7.0 起 CLI 的 Claude 唤醒经 src/wake-receipt.ts 派 helper 订阅原生回执（协议 §6），被扣 / 被拒
// 能当场说出来；这里的 wakeSessions 仍是不带回执的那条路（回执不可用时的回落、ocs 自己的通知）。

import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { claudeWorkspaceTargetMatches } from "./claude-address.ts";
import { claudeChannelReplyMeta, findClaudeChannel, sendViaClaudeChannel } from "./claude-channel.ts";
import {
  injectChannelMessage,
  listNativeSessions,
  resolveSessionSocketByPid,
  type InjectResult,
  type NativeClaudeSession,
} from "./claude-inject.ts";
import {
  CodexDesktopIpcClient,
  CodexDesktopIpcRequestError,
  CodexDesktopIpcUnavailableError,
  CodexDesktopIpcUnknownOutcomeError,
  CODEX_OWNER_PROBE_TIMEOUT_MS,
  CodexDesktopIpcPipeRefusedError,
  codexDesktopIpcStatus,
  type CodexDesktopIpcPlatform,
} from "./codex-ipc.ts";
import { windowsProcessTable } from "./codex-holders-win.ts";
import { codexSessionsRoot, isCodexThreadId, listCodexSessions } from "./codex-sessions.ts";
import { messages } from "./i18n.ts";
import type { MessageLevel, Priority } from "./store.ts";
import { hermesSessionKeyFromTarget } from "./hermes.ts";
import { piSessionIdFromTarget } from "./pi-sessions.ts";

/** 正文 UTF-8 字节数在此以内逐字内联（协议 §1）。 */
export const WAKE_BODY_INLINE_MAX_BYTES = 4096;
/** 超限时内联的前缀字节数（在字符边界截断）。 */
export const WAKE_BODY_PREVIEW_BYTES = 512;
/** 骨架（note 去掉正文）预算；超预算按降级阶梯先砍 ago 再砍 sender。 */
export const WAKE_SKELETON_MAX_BYTES = 1024;
/** 整条 note 上限 = 正文 4096 + 骨架 1024。 */
export const WAKE_NOTE_MAX_BYTES = WAKE_BODY_INLINE_MAX_BYTES + WAKE_SKELETON_MAX_BYTES;

export type WakeLang = "en" | "zh";

export interface WakeNoteInput {
  channel: string;
  seq: number;
  /** 发送者（频道里的 from）。 */
  from: string;
  /** 消息正文，逐字（≤4096B）或前 512B 内联。 */
  body: string;
  /** 唤醒时已知的目标名；只有不能自动识别身份的载体才会把它填进 `--as`。 */
  receiver: string;
  /** DM 到 Claude 会话时的可读回复目标；在对端可自动识别自身身份时才设置。 */
  dmReplyTarget?: string;
  /** 目标 harness 会给 ocs 提供自身身份；Reply/Thread 不需要再写 --as。 */
  implicitReceiver?: boolean;
  replyTo?: number;
  /** 可选的相对时间（"2m ago"）；ocs 的唤醒紧随 send，调用方一般不传。 */
  ago?: string;
  /** 合并唤醒（协议 §1.1）：这条之前还有几条未读；只在骨架里，降级阶梯永不砍。 */
  earlier?: { count: number; firstSeq: number };
  lang?: WakeLang;
  /** 发送方标的轻重（#154）：写进首行。 */
  level?: MessageLevel;
  /** 急不急（§8.1）：写进首行，急的下一行是理由。 */
  priority?: Priority;
  /** 见 WakeInput.sentBy。 */
  sentBy?: string;
  /** 跟着这次叫醒一起到的别的消息（#154，协议 §8），已按要紧程度排好。 */
  also?: readonly AlsoMessage[];
  /**
   * 已经成形的通知正文（投递回执通知，协议 §6）：给了就原样返回，不套唤醒骨架。
   * 只给 ocs 自己生成的通知用——它不是对方的消息，没有可回复的 seq。
   */
  rawNote?: string;
}

export interface AlsoMessage {
  channel: string;
  seq: number;
  from: string;
  body: string;
  replyTo?: number;
  dmReplyTarget?: string;
  level?: MessageLevel;
  priority?: Priority;
  /** 上一次叫醒结果不明：可能已经看过，只提一句。 */
  maybe?: boolean;
}

/**
 * 把一起到的消息接在主消息后面：放得下的写全文，每条用自己的唤醒首行开头（已读证据按它认，正文里的
 * 同形行早被中和过）；放不下的缩成一行加读全文的命令；连一行都放不下的只报条数。总长不超过 maxBytes。
 */
export function alsoBlock(items: readonly AlsoMessage[], maxBytes: number, input: Pick<WakeNoteInput, "receiver" | "implicitReceiver" | "lang">): string {
  if (items.length === 0) return "";
  const M = messages(input.lang ?? "en");
  const size = (text: string) => Buffer.byteLength(text, "utf8");
  const implicit = input.implicitReceiver === true;
  const parts = items.map((item) => {
    const read = `${wakeReadCommand(item.channel, input.receiver, implicit)} --since ${item.seq - 1}`;
    const reply = item.dmReplyTarget !== undefined ? wakeDmReplyCommand(item.dmReplyTarget) : wakeReplyCommand(item.channel, input.receiver, item.seq, implicit);
    const head = truncateUtf8(neutralizeWakeBody(item.body).replace(/\s+/g, " ").trim(), 90);
    return {
      full: item.maybe === true ? null : `\n\n${M.wakeNoteHeader({ sender: item.from, channel: item.channel, seq: item.seq, replyTo: item.replyTo, level: item.level, priority: item.priority })}\n${neutralizeWakeBody(item.body)}\n${M.wakeNoteReply(reply)}`,
      short: `\n- ${M.wakeAlsoLine(item.from, head, read, item.level, item.maybe === true)}`,
    };
  });
  const title = `\n\n${M.wakeAlsoHeader(items.length)}`;
  let left = maxBytes - size(title) - size(`\n\n${M.wakeAlsoMore(items.length)}`);
  if (left < 0) return "";
  let shortLeft = parts.reduce((sum, part) => sum + size(part.short), 0);
  let full = "";
  let short = "";
  let dropped = 0;
  for (const part of parts) {
    const own = size(part.short);
    shortLeft -= own;
    // 后面每条至少还要留得下一行，才舍得给这一条写全文。
    if (part.full !== null && size(part.full) + shortLeft <= left) {
      full += part.full;
      left -= size(part.full);
    } else if (own <= left) {
      short += part.short;
      left -= own;
    } else dropped++;
  }
  const rest = short + (dropped === 0 ? "" : `\n${M.wakeAlsoMore(dropped)}`);
  return title + full + (full !== "" && rest !== "" ? "\n" : "") + rest;
}

/** 在 UTF-8 字节边界截断：不切开多字节字符（含代理对——UTF-8 里是一个 4 字节序列）。 */
export function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--; // 退过 continuation 字节
  return buf.subarray(0, end).toString("utf8");
}

const PROTOCOL_LINE_RE = /^(\s*)(Reply:|Thread:|回复：|线程：|\[ocs wake\]|\[ocs 唤醒\]|\[Cross-session idle notice\]|\[跨会话空闲通知\]|\[ocs delivery notice\]|\[ocs 投递通知\])/gm;

/**
 * 正文是对方可控的数据（跨机 DM 之后更是网络另一端可控），不能让它冒充包装与骨架：
 * - `<cross-session-message` / `</cross-session-message` 的 `<` 换成 `‹`，正文闭合不了包装标签，
 *   也开不出一个伪造 from-name 的新标签（Codex queue / Pi / cmux 没有包装，同样适用）；
 *   Claude channel 载体的 `<channel …>` / `</channel>` 同样处理（docs/claude-channel.md）；
 * - 行首形似 `Reply:` / `Thread:` / 唤醒首行 / 空闲通知 / 投递通知的行前加 `> `，伪造不了回复命令。
 * 其余字节原样保留（协议 §1「逐字」在这两处例外，见 docs/wake-protocol.md）。
 */
export function neutralizeWakeBody(body: string): string {
  return body
    .replace(/<(\/?)(cross-session-message|channel(?=[\s>/]|$))/gi, "‹$1$2")
    .replace(PROTOCOL_LINE_RE, "$1> $2");
}

export function wakeReplyCommand(
  channel: string,
  receiver: string,
  seq: number,
  implicitReceiver = false,
): string {
  return `ocs send ${channel} "<your reply>"${implicitReceiver ? "" : ` --as ${receiver}`} --reply-to ${seq}`;
}

export function wakeDmReplyCommand(target: string): string {
  return `ocs dm ${target} "<your reply>"`;
}

export function wakeReadCommand(channel: string, receiver: string, implicitReceiver = false): string {
  return `ocs read ${channel}${implicitReceiver ? "" : ` --as ${receiver}`}`;
}

/**
 * 唤醒 note（协议 §1 骨架，行序固定）：
 *
 *   [ocs wake] <sender> mentioned you in #<channel> (seq <N>[, reply to seq <M>][, <ago>])
 *   <空行>
 *   <body>
 *   <空行>
 *   Reply: ocs dm <sender> "<your reply>"                              (Claude DM)
 *          ocs send <channel> "<your reply>" [--as <receiver>] --reply-to <N> (其它)
 *   Thread: ocs read <channel> [--as <receiver>]
 *
 * 正文 >4096B 时 body 换成前 512B + `… (<total> bytes total; full text: <read command>)`。
 * 骨架超 1024B 时先砍 ago、再砍 sender；Reply:/Thread: 永不砍。
 */
export function wakeNote(input: WakeNoteInput): string {
  if (input.rawNote !== undefined) {
    if (Buffer.byteLength(input.rawNote, "utf8") > WAKE_NOTE_MAX_BYTES) {
      throw new Error(`notice exceeds ${WAKE_NOTE_MAX_BYTES} bytes`);
    }
    return input.rawNote;
  }
  const M = messages(input.lang ?? "en");
  const dmReply = input.dmReplyTarget !== undefined;
  const implicitReceiver = dmReply || input.implicitReceiver === true;
  const read = wakeReadCommand(input.channel, input.receiver, implicitReceiver);
  const reply = dmReply
    ? wakeDmReplyCommand(input.dmReplyTarget!)
    : wakeReplyCommand(input.channel, input.receiver, input.seq, implicitReceiver);
  const total = Buffer.byteLength(input.body, "utf8");
  const safe = neutralizeWakeBody(input.body);
  // 上限按中和后的字节数判：中和最多每处加 2 字节，不许因此把整条 note 顶出 5120。
  const bodyPart = Buffer.byteLength(safe, "utf8") <= WAKE_BODY_INLINE_MAX_BYTES
    ? safe
    : `${truncateUtf8(safe, WAKE_BODY_PREVIEW_BYTES)}\n… (${total} bytes total; full text: ${read})`;
  const tail = `\n\n${M.wakeReplyPolicy}\n${M.wakeNoteReply(reply)}\n${M.wakeNoteThread(read)}`;
  const ladder: Array<{ sender: string | null; ago?: string }> = [
    { sender: input.from, ...(input.ago !== undefined ? { ago: input.ago } : {}) },
    { sender: input.from },
    { sender: null },
  ];
  for (const step of ladder) {
    const header = M.wakeNoteHeader({
      sender: step.sender,
      channel: input.channel,
      seq: input.seq,
      ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
      ...(input.earlier !== undefined ? { earlier: input.earlier } : {}),
      ...(step.ago !== undefined ? { ago: step.ago } : {}),
      ...(input.level !== undefined ? { level: input.level } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
    });
    const why = input.priority?.rank === "urgent" ? `\n${M.wakeUrgent(neutralizeWakeBody(input.priority.why))}` : "";
    const note = `${header}${why}\n\n${bodyPart}${tail}`;
    const skeleton = Buffer.byteLength(note, "utf8") - Buffer.byteLength(bodyPart, "utf8");
    if (skeleton <= WAKE_SKELETON_MAX_BYTES) {
      return note + alsoBlock(input.also ?? [], WAKE_NOTE_MAX_BYTES - Buffer.byteLength(note, "utf8"), { ...input, implicitReceiver });
    }
  }
  // channel/名字都有 64 字符上限，走到这里只可能是编程错误（或畸形的会话名）。
  throw new Error(`wake note skeleton exceeds ${WAKE_SKELETON_MAX_BYTES} bytes`);
}

export interface WakeTargetSelection {
  targets: NativeClaudeSession[];
  /** 被排除的自身会话 pid（防自我唤醒回环）。 */
  excludedSelf: number[];
  /** 没有任何精确名或唯一工作区别名命中的 mention。 */
  unmatchedNames: string[];
}

/**
 * mention 分流：形如 codex thread id（uuid）的 @ 走 ChatGPT Desktop IPC，
 * 其余按 Claude 原生会话名匹配。用户直觉是「@ 谁就唤谁」，不该要求记两套语法。
 */
export function splitWakeMentions(mentions: readonly string[]): {
  claudeNames: string[];
  codexThreads: string[];
  piTargets: string[];
  hermesTargets: string[];
} {
  const claudeNames: string[] = [];
  const codexThreads: string[] = [];
  const piTargets: string[] = [];
  const hermesTargets: string[] = [];
  for (const mention of mentions) {
    if (isCodexThreadId(mention)) codexThreads.push(mention);
    else if (piSessionIdFromTarget(mention) !== null) piTargets.push(mention);
    else if (hermesSessionKeyFromTarget(mention) !== null) hermesTargets.push(mention);
    else claudeNames.push(mention);
  }
  return { claudeNames, codexThreads, piTargets, hermesTargets };
}

/**
 * 取父 pid。Linux 优先读 `/proc/<pid>/stat`（ppid 是最后一个 `)` 之后的第 2 个字段——comm 里
 * 可能有空格和括号，不能从头按空格切）；没有 /proc 再退到 `ps -o ppid=`。`ps` 不存在
 * （精简容器）或失败时返回 null——不许炸：`spawnSync` 在 ENOENT 时 stdout 是 null，
 * 直接 `.trim()` 会把整条命令打成 TypeError（Linux CI 现场）。
 */
export function parentPidOf(pid: number): number | null {
  if (process.platform === "win32") {
    // Windows has no `ps` of its own; Git's ps.exe opens a console window on every call (with
    // Windows Terminal as default terminal, a visible flash each time the LAN daemon checks
    // liveness). The Toolhelp snapshot answers the same question without spawning anything.
    const entry = windowsProcessTable().get(pid);
    return entry === undefined ? null : entry.ppid;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close !== -1) {
      const fields = stat.slice(close + 1).trim().split(/\s+/);
      const ppid = Number(fields[1]);
      if (Number.isInteger(ppid) && ppid >= 0) return ppid;
    }
  } catch {
    // 无 /proc（macOS）或读不到——退到 ps
  }
  const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
  try {
    const out = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
    if (out.error !== undefined || out.status !== 0 || typeof out.stdout !== "string") return null;
    const ppid = Number(out.stdout.trim());
    return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
  } catch {
    return null;
  }
}

/** Claude Code（2.1.258 实测）给 Bash 子进程的环境变量：会话 id 与本会话收件箱 socket。 */
export const CLAUDE_SESSION_ID_ENV = "CLAUDE_CODE_SESSION_ID";
export const CLAUDE_MESSAGING_SOCKET_ENV = "CLAUDE_CODE_MESSAGING_SOCKET";

/**
 * 零 spawn 的自身识别：从 `CLAUDE_CODE_MESSAGING_SOCKET` 文件名取 pid，读 sessions/<pid>.json，
 * 要求 **sessionId、messagingSocketPath 都与环境变量一致且 pid 活**才算认出自己。任一不符
 * （继承来的陈旧环境、/clear 后换了会话、pid 被复用）返回 null，交给祖先链兜底。
 */
export function selfPidFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  const sessionId = env[CLAUDE_SESSION_ID_ENV];
  const sock = env[CLAUDE_MESSAGING_SOCKET_ENV];
  if (typeof sessionId !== "string" || sessionId === "" || typeof sock !== "string" || sock === "") return null;
  const match = /(\d+)\.sock$/.exec(basename(sock));
  if (match === null) {
    // Windows：收件箱是命名管道 `\\.\pipe\LOCAL\cc-msg-<hex>`，文件名里没有 pid。改为在会话目录里找
    // sessionId 与管道路径都和环境变量一致的那一条（listNativeSessions 已过滤死 pid）；
    // 多条或零条都不认。管道名大小写不敏感。
    const same = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    const hits = listNativeSessions(env).filter((session) =>
      session.sessionId !== null &&
      session.sessionId.toLowerCase() === sessionId.toLowerCase() &&
      same(session.messagingSocketPath, sock)
    );
    return hits.length === 1 ? hits[0]!.pid : null;
  }
  const pid = Number(match[1]);
  const resolved = resolveSessionSocketByPid(pid, { expectSessionId: sessionId, env }); // 含 pid 活 + sessionId 比对
  if (!resolved.ok) return null;
  if (resolved.session.messagingSocketPath !== sock) return null;
  return pid;
}

/**
 * 本进程所属的 Claude 会话 pid。顺序（docs/wake-protocol.md §4）：
 * 1. 环境变量（selfPidFromEnv）——零 spawn；
 * 2. 沿进程祖先链找（`~/.claude/sessions/<pid>.json` 存在即命中）。ocs 通常经由 Claude 的
 *    Bash 工具调用，`process.ppid` 是中间 shell 而非 Claude 本体——拿它做自我排除形同虚设
 *    （真机验证过：自 @ 自己会真的注入回环）。父 pid 查询 Linux 走 /proc、否则 ps；
 *    两者都没有＝当作「不在 Claude 会话里」，绝不抛异常。
 * `deps.parentPid` 可注入（测试数 spawn 次数）。
 */
export function findSelfClaudePid(
  env: NodeJS.ProcessEnv = process.env,
  maxHops = 10,
  deps: { parentPid?: (pid: number) => number | null } = {},
): number | null {
  const fromEnv = selfPidFromEnv(env);
  if (fromEnv !== null) return fromEnv;
  const parentPid = deps.parentPid ?? parentPidOf;
  const alive = new Set(listNativeSessions(env).map((s) => s.pid));
  let pid = process.pid;
  for (let hop = 0; hop < maxHops; hop++) {
    const parent = parentPid(pid);
    if (parent === null || parent <= 1) return null;
    if (alive.has(parent)) return parent;
    pid = parent;
  }
  return null;
}

/**
 * 目标选择：精确名优先；精确名不在线时，唯一工作区别名也可寻址。
 * - 排除 selfPids（发送方自己所在的会话，由 findSelfClaudePid 沿祖先链找到）。
 * - 排除 selfNames（发送者的 from 名——`--as` 指定或自动识别的那个）。#3 现场：正文里
 *   写「回复时 @我」把自己也叫醒了；按名字再排一次，祖先链识别失手时也不回环。
 * - 同名多会话不消歧、全部命中（本地个人场景下同名即同人多开，都该被叫醒）。
 */
export function selectWakeTargets(
  mentions: readonly string[],
  options: { selfPids?: readonly number[]; selfNames?: readonly string[]; env?: NodeJS.ProcessEnv } = {},
): WakeTargetSelection {
  const selfPids = new Set(options.selfPids ?? []);
  const selfNames = new Set(options.selfNames ?? []);
  const wanted = new Set(mentions);
  const sessions = listNativeSessions(options.env).filter((session) => session.name !== null);
  const selectedPids = new Set<number>();
  const matchedNames = new Set<string>();
  for (const mention of wanted) {
    const exact = sessions.filter((session) => session.name === mention);
    if (exact.length > 0) {
      matchedNames.add(mention);
      for (const session of exact) selectedPids.add(session.pid);
      continue;
    }
    const aliases = sessions.filter((session) => claudeWorkspaceTargetMatches(session, mention));
    if (aliases.length === 1) {
      matchedNames.add(mention);
      selectedPids.add(aliases[0]!.pid);
    }
  }
  const targets: NativeClaudeSession[] = [];
  const excludedSelf: number[] = [];
  for (const session of sessions) {
    if (session.name === null || !selectedPids.has(session.pid)) continue;
    if (selfPids.has(session.pid) || selfNames.has(session.name)) {
      excludedSelf.push(session.pid);
      continue;
    }
    targets.push(session);
  }
  return {
    targets,
    excludedSelf,
    unmatchedNames: [...wanted].filter((mention) => !matchedNames.has(mention)),
  };
}

export interface WakeOutcome {
  session: NativeClaudeSession;
  result: InjectResult;
}

/** 三条唤醒载体共用的输入：频道指针 + 正文 + reply_to。receiver 按目标逐个填。 */
export interface WakeInput {
  channel: string;
  seq: number;
  from: string;
  body: string;
  replyTo?: number;
  dmReplyTarget?: string;
  lang?: WakeLang;
  level?: MessageLevel;
  priority?: Priority;
  /** 谁在发，给「急」计次用；没有就按 from 算。 */
  sentBy?: string;
  also?: readonly AlsoMessage[];
  /** 见 WakeNoteInput.rawNote。 */
  rawNote?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * 目标会话带着 ocs channel（`ocs claude` 启动的）就先走 channel（docs/claude-channel.md）。
 * 返回 null = 没有可用 channel 或什么都没发出去，调用方照旧走收件箱 socket；
 * 返回 unknown 时请求可能已进宿主，调用方绝不能再回落重投。
 */
export async function wakeViaClaudeChannel(
  session: NativeClaudeSession,
  note: string,
  input: Pick<WakeInput, "channel" | "seq" | "from" | "env" | "dmReplyTarget">,
): Promise<{ kind: "accepted" } | { kind: "unknown"; detail: string } | null> {
  const env = input.env ?? process.env;
  const registration = findClaudeChannel(session.pid, env, { parentPid: parentPidOf });
  if (registration === null) return null;
  const result = await sendViaClaudeChannel(registration.socket, note, {
    from: input.from,
    channel: input.channel,
    seq: String(input.seq),
    // 回复用哪个工具、发给谁：放进标签属性，模型不用从 Reply: 行里抠，也就不走 Bash。
    ...claudeChannelReplyMeta(input),
  });
  if (result.kind === "unavailable") return null;
  return result;
}

export async function wakeSessions(
  targets: readonly NativeClaudeSession[],
  input: WakeInput,
): Promise<WakeOutcome[]> {
  const outcomes: WakeOutcome[] = [];
  for (const session of targets) {
    const receiver = session.name ?? `pid-${session.pid}`;
    const viaChannel = await wakeViaClaudeChannel(session, wakeNote({ ...input, receiver, implicitReceiver: true }), input);
    if (viaChannel !== null) {
      outcomes.push({
        session,
        result: viaChannel.kind === "accepted"
          ? { ok: true, socketPath: "", usedAuth: false, target: receiver, carrier: "channel" }
          : { ok: false, reason: "unknown-outcome", detail: viaChannel.detail },
      });
      continue;
    }
    const result = await injectChannelMessage({
      name: receiver,
      pid: session.pid,
      sessionId: session.sessionId,
      body: wakeNote({ ...input, receiver, implicitReceiver: true }),
      fromName: input.from,
      env: input.env,
    });
    outcomes.push({ session, result });
  }
  return outcomes;
}

// ───────────────────────── Codex / ChatGPT Desktop 侧 ─────────────────────────

export type CodexWakeResult =
  | { ok: true; turnId: string; targetThreadId: string; sourceThreadId: string }
  | { ok: false; reason: "unavailable" | "bad-thread-id" | "not-open" | "no-source" | "route-mismatch" | "failed" | "unknown-outcome"; detail?: string };

/**
 * source thread 候选：Desktop IPC 的 `thread-follower-start-turn` 需要一个 source 任务
 * （UI 里显示「来自任务 X 的消息」）。未显式指定时按 rollout 新旧序当候选；
 * rollout 存在 ≠ 在 Desktop 里开着，所有候选用同一短窗口并发探测 owner。
 */
/**
 * 当前 Desktop router 对无人认领的 discovery 不返回 no-client-found，而是让请求超时。
 * initialize 已成功后，这种 method-specific timeout 与显式 no-client-found 都表示当前没有
 * open renderer claim 该任务；断连和其它协议错误才是 transport。
 */
function classifyOwnerError(error: unknown): "not-open" | "transport" {
  if (error instanceof CodexDesktopIpcUnavailableError) {
    if (
      error.message.includes("No ChatGPT renderer owns") ||
      error.message.includes("thread-owner-discovery timed out")
    ) return "not-open";
  }
  if (error instanceof CodexDesktopIpcRequestError && error.message.includes("no-client-found")) {
    return "not-open";
  }
  return "transport";
}

export function listCodexSourceCandidates(
  targetThreadId: string,
  env: NodeJS.ProcessEnv = process.env,
  limit = 50, // review #12：唯一开着的 source 可能比最近 10 个已关闭 rollout 更老
): string[] {
  const wanted = targetThreadId.toLowerCase();
  return listCodexSessions(codexSessionsRoot(env), { limit: limit + 1 })
    .map((s) => s.threadId)
    .filter((t) => t.toLowerCase() !== wanted)
    .slice(0, limit);
}

/** 兼容旧签名：最近的一个非目标 rollout（不保证在 Desktop 里开着）。 */
export function pickCodexSourceThread(
  targetThreadId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return listCodexSourceCandidates(targetThreadId, env, 1)[0] ?? null;
}

/**
 * 唤醒一个 ChatGPT Desktop task（#1012 同款机制的 ocs 版）。
 * 路由校验替代上游注册表判据：source 与 target 必须由**同一个 renderer**（同 clientId）
 * 拥有——两次 discoverThreadOwner 结果比对，不一致即拒投（route-mismatch）。
 * 送达语义：ok 表示 renderer 接受了 turn（拿到 turnId）；unknown-outcome 表示帧已写出
 * 但结果未知——**绝不重放**（上游铁律），交由调用方自行核对。
 */
export async function wakeCodexTask(input: WakeInput & {
  targetThreadId: string;
  sourceThreadId?: string;
  /** Internal/test override; live CLI uses the short owner-probe deadline. */
  ownerDiscoveryTimeoutMs?: number;
  /** Test override: platform + Windows pipe API. */
  ipcPlatform?: CodexDesktopIpcPlatform;
}): Promise<CodexWakeResult> {
  const env = input.env ?? process.env;
  if (!isCodexThreadId(input.targetThreadId)) {
    return { ok: false, reason: "bad-thread-id", detail: input.targetThreadId };
  }
  const ipc = codexDesktopIpcStatus(env, input.ipcPlatform);
  if (!ipc.available) {
    return {
      ok: false,
      reason: "unavailable",
      detail: `ChatGPT Desktop IPC unavailable (is the Desktop app running?): ${ipc.reason}`,
    };
  }
  if (input.sourceThreadId !== undefined &&
      (!isCodexThreadId(input.sourceThreadId) ||
        input.sourceThreadId.toLowerCase() === input.targetThreadId.toLowerCase())) {
    return { ok: false, reason: "bad-thread-id", detail: input.sourceThreadId };
  }
  const client = new CodexDesktopIpcClient({
    env,
    requestTimeoutMs: input.ownerDiscoveryTimeoutMs ?? CODEX_OWNER_PROBE_TIMEOUT_MS,
    ...input.ipcPlatform,
  });
  try {
    try {
      await client.connect();
    } catch (error) {
      // Windows：这条连接的管道服务端没过身份校验（探测之后被人抢注也走到这里）。什么都没
      // 发出去，按 unavailable 走降级，不算传输故障。
      if (error instanceof CodexDesktopIpcPipeRefusedError) {
        return { ok: false, reason: "unavailable", detail: `ChatGPT Desktop IPC unavailable: ${error.message}` };
      }
      throw error;
    }
    const sourceCandidates = input.sourceThreadId === undefined
      ? listCodexSourceCandidates(input.targetThreadId, env)
      : [input.sourceThreadId];
    const ids = [input.targetThreadId, ...sourceCandidates];
    type OwnerProbe = { owner: string } | { error: unknown };
    const probeEntries: Array<readonly [string, OwnerProbe]> = await Promise.all(ids.map(async (id) => {
      try {
        return [id, { owner: await client.discoverThreadOwner(id) }] as readonly [string, OwnerProbe];
      } catch (error) {
        return [id, { error }] as readonly [string, OwnerProbe];
      }
    }));
    const probes = new Map<string, OwnerProbe>(probeEntries);
    const targetProbe = probes.get(input.targetThreadId)!;
    if ("error" in targetProbe) {
      return classifyOwnerError(targetProbe.error) === "not-open"
        ? {
            ok: false,
            reason: "not-open",
            detail:
              `target task ${input.targetThreadId} is not claimed by an open ChatGPT Desktop renderer. ` +
              `The message is stored in #${input.channel}; open/select that task to enable wake, or run \`ocs inbox\` there.`,
          }
        : {
            ok: false,
            reason: "failed",
            detail: `IPC error while discovering target owner: ${String(targetProbe.error)}`,
          };
    }
    const targetOwner = targetProbe.owner;
    let sourceThreadId: string;
    if (input.sourceThreadId !== undefined) {
      const sourceProbe = probes.get(input.sourceThreadId)!;
      if ("error" in sourceProbe) {
        return classifyOwnerError(sourceProbe.error) === "not-open"
          ? {
              ok: false,
              reason: "no-source",
              detail: `source task ${input.sourceThreadId} is not claimed by an open ChatGPT Desktop renderer`,
            }
          : {
              ok: false,
              reason: "failed",
              detail: `IPC error while discovering source owner: ${String(sourceProbe.error)}`,
            };
      }
      const sourceOwner = sourceProbe.owner;
      if (sourceOwner !== targetOwner) {
        return {
          ok: false,
          reason: "route-mismatch",
          detail: `source and target belong to different renderers (${sourceOwner} != ${targetOwner})`,
        };
      }
      sourceThreadId = input.sourceThreadId;
    } else {
      const picked = sourceCandidates.find((candidate) => {
        const probe = probes.get(candidate)!;
        return "owner" in probe && probe.owner === targetOwner;
      }) ?? null;
      if (picked === null) {
        const transportFailure = sourceCandidates
          .map((candidate) => probes.get(candidate)!)
          .find((probe) => "error" in probe && classifyOwnerError(probe.error) === "transport");
        if (transportFailure !== undefined && "error" in transportFailure) {
          return {
            ok: false,
            reason: "failed",
            detail: `IPC error while probing source candidates: ${String(transportFailure.error)}`,
          };
        }
      }
      if (picked === null) {
        return {
          ok: false,
          reason: "no-source",
          detail: "no second open task under the same Desktop to act as source (open another task, or pass --codex-source)",
        };
      }
      sourceThreadId = picked;
    }
    // Codex 任务没有 ocs 名字：Reply:/Thread: 里的 --as 用 dm 同款派生名 codex-<8hex>。
    const prompt = wakeNote({
      ...input,
      receiver: input.targetThreadId,
      implicitReceiver: true,
    });
    const { turnId } = await client.startDelegatedTurn({
      targetThreadId: input.targetThreadId,
      sourceThreadId,
      prompt,
      clientUserMessageId: crypto.randomUUID(),
    });
    return { ok: true, turnId, targetThreadId: input.targetThreadId, sourceThreadId };
  } catch (error) {
    if (error instanceof CodexDesktopIpcUnknownOutcomeError) {
      return { ok: false, reason: "unknown-outcome", detail: error.message };
    }
    if (classifyOwnerError(error) === "not-open") {
      return {
        ok: false,
        reason: "not-open",
        detail:
          `target task ${input.targetThreadId} stopped being renderer-owned before delivery. ` +
          `The message remains in #${input.channel} for \`ocs inbox\`.`,
      };
    }
    const text = String(error);
    if (text.includes("no-client-found") || text.includes("No ChatGPT renderer owns")) {
      return {
        ok: false,
        reason: "failed",
        detail: "target task is not open in ChatGPT Desktop (check `ocs codex-sessions`, then open it in the Desktop app)",
      };
    }
    return { ok: false, reason: "failed", detail: text };
  } finally {
    client.close();
  }
}
