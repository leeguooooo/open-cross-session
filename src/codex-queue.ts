// Codex 官方跨会话通道：`codex queue --thread <id> --message <text>`。
//
// 为什么这条路优先于 ChatGPT Desktop IPC 和 cmux 按键注入：
//   * `codex queue` 是公开的 CLI 表面，按 thread UUID 精确寻址，不碰终端、不模拟按键，
//     也不要求目标被 Desktop renderer 认领——终端里裸跑的 codex TUI 一样能收到。
//   * Desktop IPC（codex-ipc.ts）是 ChatGPT.app 的私有协议（铁律 5），宿主升级可能破；
//     cmux 注入要求用户装 cmux，且靠 `codex-<8hex>` 标题正则匹配，都是绕路。
// 实测（v0.153.4）：往 tmux 里一个纯终端 codex TUI queue 一条消息，TUI 真的跑了那一轮。
// 不需要 `codex app-server daemon start`（那条命令另外要求官方 standalone 安装）。
//
// 送达语义 —— 与铁律 4（Claude 注入 ok ≠ 已送达）同构，而且更严格:
//   `codex queue` 是往 thread store 写待处理输入，**不是投递**。目标会话已经退出时它
//   照样 exit=0 并打印 "Queued message …"。所以活性判断必须由我们自己做，绝不能拿
//   queue 的退出码清欠账。活性证据取 rollout 文件的持有者：活着的 codex 进程一直
//   打开着自己的 rollout，`lsof -t <rollout>` 拿到 pid 即为在跑（终端/Desktop 通用，
//   比标题匹配和 renderer 认领都硬）。
//
// 超时/信号杀死一律记 unknown-outcome：帧可能已写进 store（铁律 5，绝不重放）。

import { spawnSync } from "node:child_process";
import fs, { constants, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isCodexThreadId, listCodexRolloutFiles, codexSessionsRoot } from "./codex-sessions.ts";
import { codexDaemonLoadedPid } from "./codex-daemon.ts";
import { windowsProcessTable, windowsRolloutHolders } from "./codex-holders-win.ts";

/** `codex --version` 探测预算。 */
export const CODEX_CLI_PROBE_TIMEOUT_MS = 3000;
/** `codex queue` 预算：要连 thread store，比纯探测宽。 */
export const CODEX_QUEUE_TIMEOUT_MS = 20_000;
/** `lsof` 预算：单文件查询，很快；卡住就当查不到（fail closed）。 */
export const CODEX_LSOF_TIMEOUT_MS = 4000;

export type CodexQueueResult =
  | { ok: true; messageId: string | null; threadId: string; pid: number }
  | {
      ok: false;
      reason: "unavailable" | "bad-thread-id" | "not-live" | "failed" | "unknown-outcome";
      detail?: string;
    };

let cliProbeCache: string | null | undefined;

/** 测试用：清掉 `codex` CLI 可用性缓存。 */
export function resetCodexCliProbeCache(): void {
  cliProbeCache = undefined;
}

/**
 * PATH 之外再找的常见安装目录。launchd（`ocs lan up` 的 LaunchAgent）和 systemd --user
 * 拉起的进程 PATH 只有 `/usr/bin:/bin:/usr/sbin:/sbin`，官方安装脚本放的 `~/.local/bin/codex`、
 * Homebrew 的 `/opt/homebrew/bin/codex` 都不在里面——局域网守护进程因此判定 `codex queue`
 * 不可用，Desktop IPC 又投不进时消息只能停在 inbox。只认这几个固定目录，不扫描任意路径。
 */
export function codexFallbackDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  if (process.platform === "win32") {
    // The official standalone installer puts codex.exe here (not on PATH in every shell).
    const local = windowsEnv(env, "LOCALAPPDATA")?.trim();
    return local ? [join(local, "Programs", "OpenAI", "Codex", "bin")] : [];
  }
  const home = env.HOME?.trim();
  return [
    ...(home ? [join(home, ".local", "bin")] : []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
}

/**
 * 可执行的 `codex` 绝对路径：先按 PATH，再按 codexFallbackDirs；找不到返回 null。
 *
 * 这里刻意不 spawn：起一次 `codex queue --help` 实测 489ms，而 send 路径和 `ocs who`
 * 每次都要问一遍，等于给每条消息白付半秒。可执行位检查是纯 stat，同样能答出「codex
 * 是不是真实二进制」——shell 别名/函数照样答 null，那正是我们要拦的情况。
 * 「装了但版本太老、没有 queue 子命令」交给真实调用去报错（owner 已定：不考虑老版本），
 * doctor 另有完整探测。
 */
export function resolveCodexBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const windows = process.platform === "win32";
  const searchPath = windows ? windowsEnv(env, "PATH") ?? "" : env.PATH ?? "";
  const dirs = [...searchPath.split(windows ? ";" : ":").filter((dir) => dir !== ""), ...codexFallbackDirs(env)];
  for (const dir of dirs) {
    // Windows: only a real codex.exe. A `codex.cmd` npm shim would need a shell to run.
    const candidate = join(dir, windows ? "codex.exe" : "codex");
    try {
      fs.accessSync(candidate, constants.X_OK);
      if (!statSync(candidate).isFile()) continue;
      return candidate;
    } catch {
      // 下一个目录
    }
  }
  return null;
}

/** 解析出的 `codex` 路径，只解析一次并缓存——send 路径上每个 codex 目标都会问。 */
function codexBinary(env: NodeJS.ProcessEnv): string | null {
  if (cliProbeCache === undefined) cliProbeCache = resolveCodexBinary(env);
  return cliProbeCache;
}

/**
 * Windows env lookup ignoring key case: `process.env` does this itself, but a copied env
 * (`{ ...process.env }`) keeps Windows' own spelling, usually `Path`.
 */
function windowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/**
 * 本机能不能走 `codex queue`。
 *
 * Windows: yes whenever a target is live. There the queue runs the rollout holder's own
 * codex.exe (see queueBinaryFor), and a holder passes isCodexRolloutHolder only as a codex
 * executable or as ChatGPT Desktop. So "available" depends on the target, not on PATH.
 */
export function codexQueueAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (process.platform === "win32") return true;
  return codexBinary(env) !== null;
}

/**
 * The `codex` binary that queues to a live target.
 *
 * Windows: the holder's own image when it is a codex executable running as us. ChatGPT Desktop
 * ships its own codex.exe inside its package, and it may be newer than a standalone CLI on PATH.
 * Writing with the exact binary that owns the thread store rules out a version mismatch. Real
 * test (Desktop 26.1209, its bundled codex 0.177): `codex queue` started a turn in the open
 * Desktop task within seconds (`turn_trigger: "queue"`). Otherwise PATH / codexFallbackDirs.
 */
function queueBinaryFor(pid: number, env: NodeJS.ProcessEnv, table?: ReadonlyMap<number, PsEntry>): string | null {
  if (process.platform === "win32") {
    const holder = (table ?? psTable(env)).get(pid);
    if (holder !== undefined && holder.owned === true && CODEX_EXECUTABLE_NAMES.has(executableName(holder)) &&
        /^[a-z]:\\/i.test(holder.comm)) {
      return holder.comm;
    }
  }
  return codexBinary(env);
}

/**
 * 起 `codex` 子进程用的命令和环境：用解析出的绝对路径，并把它所在目录放到 PATH 最前，
 * 这样 npm 装的 `#!/usr/bin/env node` 包装脚本在精简 PATH 下也能找到同目录的解释器。
 */
function codexSpawn(env: NodeJS.ProcessEnv, binary_?: string | null): { command: string; env: NodeJS.ProcessEnv } {
  const binary = binary_ === undefined ? codexBinary(env) : binary_;
  if (binary === null) return { command: "codex", env };
  // A real .exe needs no interpreter next to it, so PATH stays as it is.
  if (process.platform === "win32") return { command: binary, env };
  const dir = dirname(binary);
  const path = env.PATH ?? "";
  return { command: binary, env: path.split(":").includes(dir) ? env : { ...env, PATH: path ? `${dir}:${path}` : dir } };
}

/**
 * 完整探测：真的起一次 `codex queue --help` 确认有 `--thread`。慢（约 0.5s），只给
 * doctor 用——诊断愿意为准确性付这个钱，热路径不该付。
 */
export function codexQueueSupported(env: NodeJS.ProcessEnv = process.env): boolean {
  const codex = codexSpawn(env);
  const probe = spawnSync(codex.command, ["queue", "--help"], {
    encoding: "utf8",
    timeout: CODEX_CLI_PROBE_TIMEOUT_MS,
    env: codex.env,
  });
  return probe.status === 0 && (probe.stdout ?? "").includes("--thread");
}

/** 该 thread 的 rollout 文件路径（thread id 就是 rollout 文件名里的 UUID）。 */
export function codexRolloutPath(
  threadId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!isCodexThreadId(threadId)) return null;
  const wanted = threadId.toLowerCase();
  return listCodexRolloutFiles(codexSessionsRoot(env))
    .find((file) => file.threadId === wanted)?.path ?? null;
}

/**
 * 活性证据：拿着这个 thread 的 rollout 文件的进程 pid。
 * 活着的 codex 会话（终端 TUI 或 Desktop 任务）全程持有自己的 rollout fd；会话退出后
 * 没人持有。查不到就是查不到——宁可判死也不要往死会话投递（fail closed）。
 *
 * 「持有 rollout」是必要条件，不是充分条件：索引/监控类的第三方进程（issue #35 里那个
 * `codex-issue-runner`）同样会打开这些文件，把它们当成活会话会让 fail-closed 形同虚设
 * ——把消息 queue 给一个早退出的 thread，永远没人读。所以持有者还要过一遍身份校验
 * （见 isCodexRolloutHolder）。
 */
export function codexThreadLivePid(
  threadId: string,
  env: NodeJS.ProcessEnv = process.env,
  table?: ReadonlyMap<number, PsEntry>,
): number | null {
  return codexThreadLivePids([threadId], env, table).get(threadId.toLowerCase()) ?? null;
}

/**
 * 批量版活性探测：一次 lsof 查多个 thread，给 `ocs who` 用（逐个 spawn 会把 who 拖慢）。
 * 结果已经过持有者身份校验（见 isCodexRolloutHolder）。
 */
export function codexThreadLivePids(
  threadIds: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  /** 已解出的进程表；`ocs who` 传进来跟宿主解析共用一次 ps。 */
  table_?: ReadonlyMap<number, PsEntry>,
): Map<string, number> {
  const table = table_ ?? psTable(env);
  const holders = codexRolloutHolderPids(threadIds, env, table);
  const live = new Map<string, number>();
  for (const [threadId, pid] of holders) {
    if (isCodexRolloutHolder(pid, table)) live.set(threadId, pid);
  }
  // 第二条证据：守护进程里 loaded（codex-daemon.ts）。新会话第一轮之前没有 rollout，
  // lsof 无从查起；快照只在命令入口拍过才非空，没拍过 = 没有这条证据。
  for (const threadId of threadIds) {
    const id = threadId.toLowerCase();
    if (live.has(id)) continue;
    const daemonPid = codexDaemonLoadedPid(id);
    if (daemonPid !== null) live.set(id, daemonPid);
  }
  return live;
}

/**
 * 原始持有者：rollout 文件的 fd 持有者，**不做**身份校验。
 * `lsof -F pftn` 逐文件输出 `f<fd>` / `t<TYPE>` / `n<path>`；部分文件无人持有时 lsof 退 1，
 * 这是正常结果不是错误，只按输出解析。只认 REG（这条 rollout 文件本身）——只持有所在
 * 目录 fd 的进程不是持有者。
 */
export function codexRolloutHolderPids(
  threadIds: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  table?: ReadonlyMap<number, PsEntry>,
): Map<string, number> {
  const live = new Map<string, number>();
  // 目录树只走一次：codexRolloutPath 每次都要遍历整棵 sessions 树（本机 2500+ 文件），
  // 逐个 id 调用等于把它重复 N 遍。
  const wanted = new Set(threadIds.map((id) => id.toLowerCase()));
  const byPath = new Map<string, string>();
  for (const file of listCodexRolloutFiles(codexSessionsRoot(env))) {
    if (!wanted.has(file.threadId)) continue;
    // lsof 报的是解析过符号链接的真实路径（macOS 的 /var/folders → /private/var/folders），
    // 按原始路径匹配会全部落空。
    byPath.set(realpathOrSelf(file.path), file.threadId);
  }
  if (byPath.size === 0) return live;
  if (process.platform === "win32") {
    // Restart Manager instead of lsof (codex-holders-win.ts). With a table, only verified holders
    // count, so batches holding nothing but indexers are dropped without bisecting them.
    const accept = table === undefined ? undefined : (pid: number) => isCodexRolloutHolder(pid, table);
    for (const [path, holders] of windowsRolloutHolders([...byPath.keys()], accept).holders) {
      const id = byPath.get(path);
      if (id !== undefined && !live.has(id)) live.set(id, holders[0]!);
    }
    return live;
  }
  // Process-scoped enumeration avoids ARG_MAX when checking the entire rollout history.
  // The raw diagnostic API still accepts any holder when no process table is supplied.
  const pids = table === undefined ? null : [...table.keys()].filter((pid) => isCodexRolloutHolder(pid, table));
  if (pids !== null && pids.length === 0) return live;
  const probe = runLsof(pids === null ? ["--", ...byPath.keys()] : ["-a", "-p", pids.join(",")], env);
  for (const [path, holders] of parseLsofRegHolders(probe.stdout)) {
    const id = byPath.get(path);
    if (id !== undefined && !live.has(id)) live.set(id, holders[0]!);
  }
  return live;
}

/** 一次 lsof 的结果。`failure` 非空 = 探测本身没跑成，空输出不能当「没人持有」。 */
interface LsofProbe {
  stdout: string;
  failure: string | null;
}

/**
 * `-n -P`：不做反向 DNS / 端口名解析。codex 进程开着多条 TCP 连接，DNS 慢的网络下
 * 不带这两个开关会把整次探测拖过超时，表现成「没有活会话」。
 */
function runLsof(args: readonly string[], env: NodeJS.ProcessEnv): LsofProbe {
  const probe = spawnSync("lsof", ["-n", "-P", "-F", "pftn", ...args], {
    encoding: "utf8",
    timeout: CODEX_LSOF_TIMEOUT_MS,
    env: lsofEnv(env),
  });
  // 部分文件无人持有时 lsof 退 1，这是正常结果；只有没跑起来/超时/被杀才算失败。
  const failure = probe.error !== undefined
    ? String((probe.error as NodeJS.ErrnoException).code ?? probe.error)
    : probe.signal !== null
    ? `killed by ${probe.signal}`
    : null;
  return { stdout: probe.stdout ?? "", failure };
}

/**
 * `lsof -F pftn` 逐文件输出 `f<fd>` / `t<TYPE>` / `n<path>`。只认 REG（这条 rollout 文件
 * 本身）——只持有所在目录 fd 的进程不是持有者。返回 路径 → 持有者 pid 列表。
 */
function parseLsofRegHolders(stdout: string): Map<string, number[]> {
  const holders = new Map<string, number[]>();
  let pid: number | null = null;
  let isReg = false;
  for (const line of stdout.split("\n")) {
    const tag = line[0];
    if (tag === "p") {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    } else if (tag === "f") {
      // 每条文件记录以 f 开头：类型状态必须在这里清掉，否则会串到下一个 fd。
      isReg = false;
    } else if (tag === "t") {
      isReg = line.slice(1) === "REG";
    } else if (tag === "n" && pid !== null && isReg) {
      const path = line.slice(1);
      const list = holders.get(path) ?? [];
      if (!list.includes(pid)) list.push(pid);
      holders.set(path, list);
    }
  }
  return holders;
}

/** 诊断看的「近期」：这段时间内写过的 rollout 才可能属于活会话。 */
export const CODEX_DIAGNOSE_RECENT_MS = 24 * 60 * 60 * 1000;
/** 诊断最多扫这么多条近期 rollout（按路径传给 lsof，要躲开 ARG_MAX）。 */
const CODEX_DIAGNOSE_MAX_FILES = 64;

/**
 * `ocs who` 列不出 Codex 时为什么列不出。热路径的判活只回答「活/不活」，几种完全不同的
 * 原因在用户那里都长成同一句 "no live rollout"；这里把它们拆开，doctor 和 who 照实说。
 */
export type CodexLivenessDiagnosis =
  | { kind: "no-rollouts"; root: string }
  | { kind: "probe-failed"; tool: "lsof" | "ps" | "Toolhelp" | "Restart Manager"; detail: string }
  | { kind: "no-holder"; recent: number; root: string }
  | { kind: "holder-rejected"; holders: Array<{ pid: number; comm: string }> }
  | { kind: "live"; pids: number[] };

export function diagnoseCodexLiveness(
  env: NodeJS.ProcessEnv = process.env,
  options: { now?: number; table?: ReadonlyMap<number, PsEntry> } = {},
): CodexLivenessDiagnosis {
  const root = codexSessionsRoot(env);
  const files = listCodexRolloutFiles(root);
  if (files.length === 0) return { kind: "no-rollouts", root };
  const now = options.now ?? Date.now();
  const recent: string[] = [];
  for (const file of files) {
    try {
      if (now - statSync(file.path).mtimeMs > CODEX_DIAGNOSE_RECENT_MS) continue;
    } catch {
      continue;
    }
    recent.push(realpathOrSelf(file.path));
    if (recent.length >= CODEX_DIAGNOSE_MAX_FILES) break;
  }
  if (recent.length === 0) return { kind: "no-holder", recent: 0, root };
  const table = options.table ?? psTable(env);
  if (table.size === 0) return { kind: "probe-failed", tool: process.platform === "win32" ? "Toolhelp" : "ps", detail: "empty process table" };
  // 故意不按身份预过滤：要看到「谁持有」，才分得清「没人持有」和「持有者没过身份校验」。
  const pids = new Set<number>();
  if (process.platform === "win32") {
    const probe = windowsRolloutHolders(recent);
    if (probe.failure !== null) return { kind: "probe-failed", tool: "Restart Manager", detail: probe.failure };
    for (const holders of probe.holders.values()) for (const pid of holders) pids.add(pid);
  } else {
    const probe = runLsof(["--", ...recent], env);
    if (probe.failure !== null) return { kind: "probe-failed", tool: "lsof", detail: probe.failure };
    for (const holders of parseLsofRegHolders(probe.stdout).values()) for (const pid of holders) pids.add(pid);
  }
  if (pids.size === 0) return { kind: "no-holder", recent: recent.length, root };
  const accepted = [...pids].filter((pid) => isCodexRolloutHolder(pid, table));
  if (accepted.length > 0) return { kind: "live", pids: accepted };
  return {
    kind: "holder-rejected",
    holders: [...pids].map((pid) => ({ pid, comm: table.get(pid)?.comm ?? "?" })),
  };
}

/**
 * lsof 是系统工具，跟 `codex` CLI 在不在 PATH 上无关：调用方传进来的 env 可能是只带
 * CODEX_HOME 的最小环境，用它去找 lsof 会 ENOENT。这里固定用进程自己的 PATH。
 */
function lsofEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, PATH: process.env.PATH ?? "/usr/sbin:/usr/bin:/bin" };
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

const QUEUED_ID_RE = /Queued message ([0-9a-f-]{36})/i;

/**
 * 把一条唤醒载荷 queue 给指定 thread。
 * 只在确认目标活着之后才真的发（见文件头「送达语义」）；`livePid` 可由调用方传入以
 * 复用已经做过的活性探测，省一次 lsof。
 */
export function queueCodexThread(input: {
  threadId: string;
  prompt: string;
  env?: NodeJS.ProcessEnv;
  /** 已知的活进程 pid；不传则现场探测。 */
  livePid?: number;
}): CodexQueueResult {
  const env = input.env ?? process.env;
  const threadId = input.threadId.toLowerCase();
  if (!isCodexThreadId(threadId)) return { ok: false, reason: "bad-thread-id", detail: input.threadId };
  if (!codexQueueAvailable(env)) {
    return {
      ok: false,
      reason: "unavailable",
      detail: "`codex queue` unavailable (no codex CLI on PATH or in ~/.local/bin, /opt/homebrew/bin, /usr/local/bin)",
    };
  }
  // One process table for liveness and for picking the binary: both describe the same holder.
  const table = process.platform === "win32" ? psTable(env) : undefined;
  const pid = input.livePid ?? codexThreadLivePid(threadId, env, table);
  if (pid === null) {
    return {
      ok: false,
      reason: "not-live",
      detail:
        `no live process holds the rollout for thread ${threadId}; ` +
        `\`codex queue\` would write to the thread store with nobody to read it`,
    };
  }
  // Windows: a holder that is gone from the fresh snapshot exited after the liveness check.
  // Queueing now would leave the message unread in the thread store, so refuse before writing.
  if (table !== undefined && !isCodexRolloutHolder(pid, table)) {
    return {
      ok: false,
      reason: "not-live",
      detail: `rollout holder pid ${pid} for thread ${threadId} could not be verified before \`codex queue\` ran`,
    };
  }
  const binary = queueBinaryFor(pid, env, table);
  if (binary === null) {
    return {
      ok: false,
      reason: "unavailable",
      detail: `\`codex queue\` unavailable: holder pid ${pid} is not a codex.exe and no codex.exe is on PATH or in ` +
        `${codexFallbackDirs(env).join(", ") || "%LOCALAPPDATA%\\Programs\\OpenAI\\Codex\\bin"}`,
    };
  }
  const codex = codexSpawn(env, binary);
  const proc = spawnSync(codex.command, ["queue", "--thread", threadId, "--message", input.prompt], {
    encoding: "utf8",
    timeout: CODEX_QUEUE_TIMEOUT_MS,
    env: codex.env,
  });
  // 超时/被信号杀死：帧可能已经写进 thread store，结果未知——如实上报，绝不重放。
  if (proc.error !== undefined || proc.signal !== null) {
    return {
      ok: false,
      reason: "unknown-outcome",
      detail: `codex queue did not report an outcome (${proc.signal ?? String(proc.error)})`,
    };
  }
  if (proc.status !== 0) {
    return {
      ok: false,
      reason: "failed",
      detail: (proc.stderr ?? proc.stdout ?? "").trim() || `codex queue exited ${proc.status}`,
    };
  }
  // 活性是投递前的快照：检查到 spawn 返回之间目标可能已经退出，那条消息就静静躺在
  // thread store 里没人读。投完复查一次持有者，把这个窗口收窄到「spawn 期间」——
  // 结果按 unknown-outcome 报（帧已写出，绝不重放，见铁律 5）。
  const outcome = classifyQueueOutcome(pid, processAlive(pid) ? pid : null);
  if (outcome !== null) return outcome;
  const messageId = QUEUED_ID_RE.exec(proc.stdout ?? "")?.[1] ?? null;
  return { ok: true, messageId, threadId, pid };
}

/**
 * 进程还在不在。复查用它而不是再跑一次 lsof：lsof 要扫全机进程表，实测 349ms，而这里
 * 只需回答「刚才那个持有者是不是还活着」——一个已经在跑的 codex 不会撒手自己的 rollout。
 * signal 0 不投递信号，只做存在性检查。
 */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程还在，只是不归我们；只有 ESRCH 才是真的没了。
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 比对投递前后的 rollout 持有者。返回 null 表示同一个进程仍在跑（正常送达）；
 * 否则给出 unknown-outcome ——目标在投递期间换人或消失，消息可能已写进 store 但无人读。
 */
export function classifyQueueOutcome(
  pidBefore: number,
  pidAfter: number | null,
): CodexQueueResult | null {
  if (pidAfter === pidBefore) return null;
  return {
    ok: false,
    reason: "unknown-outcome",
    detail: pidAfter === null
      ? `target exited during delivery (was pid ${pidBefore}); the queued message may sit unread in the thread store`
      : `target changed during delivery (pid ${pidBefore} → ${pidAfter}); delivery target is ambiguous`,
  };
}

/** 一个活会话的宿主环境：控制终端 + 往上追到的 GUI 应用。 */
export interface CodexHost {
  /** `ttys002`；无控制终端（如 Desktop 托管的任务）为 null。 */
  tty: string | null;
  /** 祖先链里第一个 .app 包的名字（Terminal / iTerm2 / Ghostty / ChatGPT …）；查不到为 null。 */
  app: string | null;
}

const APP_BUNDLE_RE = /\/([^/]+)\.app\//;

/**
 * 批量解析这些 pid 的宿主。
 *
 * 为什么要有这个：agent 自己说不清自己跑在哪 —— 2026-09-07 实测，一个明明在
 * Terminal.app 里的 codex 会话自称「不挂在任何终端上」。诊断可达性只能看进程事实，
 * 不能问 agent，所以 `ocs who` 直接把 tty 和宿主 app 显示出来。
 *
 * 宿主取祖先链上第一个 `.app` 包：Terminal.app 直接命中；VS Code 这类会先撞到嵌套的
 * helper 包，所以取路径里**最先**出现的那个 .app（外层应用名）而不是最后一个。
 */
export function codexHosts(
  pids: readonly number[],
  env: NodeJS.ProcessEnv = process.env,
  /** 已解出的进程表；判活刚查过就别再 spawn 一次 ps。 */
  table_?: ReadonlyMap<number, PsEntry>,
): Map<number, CodexHost> {
  const hosts = new Map<number, CodexHost>();
  if (pids.length === 0) return hosts;
  const table = table_ ?? psTable(env);
  for (const pid of pids) {
    const self = table.get(pid);
    if (self === undefined) {
      hosts.set(pid, { tty: null, app: null });
      continue;
    }
    let app: string | null = null;
    let cursor: number | undefined = pid;
    // 深度封顶：进程表理论上无环，但 pid 复用下的坏数据不该把 who 卡死。
    for (let hop = 0; hop < 12 && cursor !== undefined && cursor > 1; hop++) {
      const node: PsEntry | undefined = table.get(cursor);
      if (node === undefined) break;
      // Windows: ChatGPT Desktop is a Store package, not a .app bundle (codex-holders-win.ts).
      if (node.desktop === true) {
        app = "ChatGPT";
        break;
      }
      const bundle = APP_BUNDLE_RE.exec(node.comm);
      if (bundle !== null) {
        app = bundle[1]!;
        break;
      }
      cursor = node.ppid;
    }
    hosts.set(pid, { tty: self.tty === "??" ? null : self.tty, app });
  }
  return hosts;
}

/** 一行进程表：`ps -A -o pid=,ppid=,tty=,comm=` 解出来的祖先链原料。 */
export interface PsEntry {
  ppid: number;
  tty: string;
  /** 可执行文件的完整路径（macOS 的 `comm` 就是路径）。 */
  comm: string;
  /** Windows only: lower-case exe name without `.exe`. POSIX entries use comm's basename. */
  name?: string;
  /** Windows only: runs as the current user (false also when its token is unreadable). */
  owned?: boolean;
  /** Windows only: ChatGPT Desktop, by package identity plus an image inside its package. */
  desktop?: boolean;
}

/** The name a holder is judged by: exact basename on POSIX, normalized exe name on Windows. */
function executableName(entry: PsEntry): string {
  return entry.name ?? entry.comm.split("/").pop() ?? "";
}

/** 全机进程表。一次 spawn，判活和宿主解析共用。 */
export function psTable(env: NodeJS.ProcessEnv = process.env): Map<number, PsEntry> {
  // Windows has no `ps`: a Toolhelp snapshot with image paths, owner and package identity.
  if (process.platform === "win32") return windowsProcessTable();
  const probe = spawnSync("ps", ["-A", "-o", "pid=,ppid=,tty=,comm="], {
    encoding: "utf8",
    timeout: CODEX_LSOF_TIMEOUT_MS,
    env: lsofEnv(env), // ps 同样是系统工具，不看调用方的 PATH
  });
  const table = new Map<number, PsEntry>();
  // 超时或被杀时可能已经吐了半张表。半张表会把活着的进程当成没有，所以按取不到算。
  if (probe.error !== undefined || probe.signal !== null) return table;
  for (const line of (probe.stdout ?? "").split("\n")) {
    // comm 可能带空格（"Visual Studio Code"），所以只按前三列切，剩下全归 comm。
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    table.set(Number(match[1]), { ppid: Number(match[2]), tty: match[3]!, comm: match[4]! });
  }
  return table;
}

const CHATGPT_BUNDLE_RE = /\/ChatGPT\.app\//;
// codex-cxs is the Codex Statebar build of the same CLI. Keep exact basenames:
// prefix/substring matching would also admit codex-issue-runner and monitors.
const CODEX_EXECUTABLE_NAMES = new Set(["codex", "codex-cxs"]);

/**
 * 这个 rollout 持有者是不是一个真的 codex 会话。
 *
 * 为什么需要（issue #35）：任何索引/监控 `~/.codex/sessions` 的第三方进程都会打开
 * rollout 文件，光看「有人持有」会把几个月前退出的会话全标成可达，投递报 queued 却
 * 永远没人读——正是 fail-closed 想拦的场景。
 *
 * 两条合法路径，对应铁律 10 的两种载体：
 *   * 终端 TUI：持有者自己（或祖先）就是 `codex` / `codex-cxs` 二进制；
 *   * Desktop 托管：持有者挂在 ChatGPT.app 的进程树下。
 * 名字按 basename 精确比（codex / codex-cxs），不用 includes；索引器、监控器不算。
 * Windows（#108）：名字是去掉 `.exe` 的小写 exe 名（codex.exe / codex-cxs.exe 精确比），
 * Desktop 按包身份 `OpenAI.Codex_…` + 映像在包目录内认（codex-holders-win.ts），
 * 并且整条链上不许出现别的用户的进程。
 */
export function isCodexRolloutHolder(pid: number, table: ReadonlyMap<number, PsEntry>): boolean {
  let cursor: number | undefined = pid;
  // 深度封顶同 codexHosts：pid 复用下的坏数据不该把判活卡死。
  for (let hop = 0; hop < 12 && cursor !== undefined && cursor > 1; hop++) {
    const node: PsEntry | undefined = table.get(cursor);
    if (node === undefined) return false;
    // Windows reports holders of every account (lsof as a normal user only sees our own).
    // Another user's process, or one whose token we cannot read, is never our session.
    if (node.owned === false) return false;
    if (CODEX_EXECUTABLE_NAMES.has(executableName(node))) return true;
    if (CHATGPT_BUNDLE_RE.test(node.comm) || node.desktop === true) return true;
    cursor = node.ppid;
  }
  return false;
}
