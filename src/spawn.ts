// `ocs spawn`（#131）：把一件事交给另一个目录里的新 agent 会话，开在看得见的终端里，并在它每轮干完、等人处理、
// 退出或没起来时通知发起方。
//
// 安全形状：所有终端（rex / tmux / Terminal / iTerm / Ghostty / wt / 无头）只运行 `<ocs> _spawn-run <uuid>`。任务正文只
// 落在 0600 的任务文件里，由这个包装进程按 argv 数组交给宿主——永远不拼进 shell、AppleScript 或 cmd.exe 字符串。
// 任务文件靠原子 rename 认领，终端恢复、重开都不会把同一件事跑第二遍。
//
// 通知（#150）：盯到会话退出为止，每干完一轮最多一条，每停在一个权限提示上最多一条。worker 这轮已经自己报过的
// 不再发（见 suppressedByReport）。Claude 用 --session-id 预先定下会话 id，按完整 id + 宿主 pid 认会话，绝不按
// 「这个目录里最新的会话」去猜。
//
// 谁来盯（#149）：macOS / Linux 的可见终端里，包装进程先派出一个脱离终端的 `_spawn-watch`，再 execve 成宿主
// 本身——宿主直接挂在 shell 下面，Rex 重启后才接得回来（它拒绝恢复挂在别的程序下面的宿主）。无头、Windows、
// 以及换不成 exec 的情况，包装进程仍是宿主的父进程，自己盯。两者靠独占创建 <id>.watch 分出唯一一个盯的人。

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, appendFileSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { stripSessionEnv } from "./claude-channel.ts";
import { listNativeSessions, resolveSessionSocketByPid } from "./claude-inject.ts";
import { codexSessionsRoot, codexShortId, listCodexRolloutFiles, listCodexSessions } from "./codex-sessions.ts";
import { spawnDetached } from "./detach.ts";
import type { Lang } from "./i18n.ts";
import { spawnMessages, type SpawnEventKind, type SpawnMessages } from "./i18n-spawn.ts";
import { formatDuration, selfCommand } from "./idle.ts";
import { claudeShortId } from "./names.ts";
import { codexTaskState, lastAssistantText, oneLine } from "./peek.ts";
import { readRecordTail, sessionRecordPath } from "./seen-wakes.ts";
import { acquireLock, ocsHome, type MessageLevel } from "./store.ts";
import { lastTurn, parseTurnStatus, type LastTurn, type TurnStatus } from "./turn-state.ts";
import { neutralizeWakeBody, truncateUtf8 } from "./wake.ts";

export const SPAWN_RUN_COMMAND = "_spawn-run";
export const SPAWN_WATCH_COMMAND = "_spawn-watch";
export type SpawnHost = "claude" | "codex";
export type Launcher = "rex" | "tmux" | "terminal" | "iterm" | "ghostty" | "wt" | "headless";
export const LAUNCHERS: readonly Launcher[] = ["rex", "tmux", "terminal", "iterm", "ghostty", "wt", "headless"];

export interface SpawnJob {
  v: 1;
  id: string;
  dir: string;
  host: SpawnHost;
  prompt: string;
  /** 用户用 --title 给的名字；没给就没有（旧记录也没有）。 */
  title?: string;
  /** 发起方的 ocs 地址；不在 agent 会话里发起时为 null（不通知、不让它回报）。 */
  spawner: string | null;
  /** 发起方是 Claude 会话：通知里才提 notify-when-idle（它只支持 Claude ↔ Claude）。 */
  spawnerIsClaude: boolean;
  /** Claude：预先定下的会话 id（--session-id）。 */
  sessionId: string | null;
  launcher: Launcher;
  /** 用户显式给的权限模式；ocs 自己从不加放行类参数。 */
  mode: string | null;
  lang: Lang;
  created: number;
  ocsHome: string;
}

export type SpawnScreen = { kind: "rex"; block: string } | { kind: "tmux"; pane: string };

export interface SpawnState {
  id: string;
  /** 包装进程；exec 之后就是宿主自己（pid 不变）。 */
  wrapperPid: number;
  /** 脱离终端的 `_spawn-watch`（包装进程 exec 成了宿主时才有）。 */
  watcherPid?: number;
  started: number;
  host: SpawnHost;
  dir: string;
  childPid?: number;
  sessionId?: string | null;
  threadId?: string;
  error?: string;
  notice?: SpawnEventKind;
  noticeExit?: number | null;
  exited?: boolean;
  exitCode?: number | null;
  screen?: SpawnScreen;
  log?: string;
  /** 干完几轮了、最近一轮的标识（watcher 重起后靠它知道漏没漏）。 */
  rounds?: number;
  roundReported?: boolean;
  held?: { count: number; status: TurnStatus; why: string };
  turnId?: string;
  /** 最近一轮结束时 worker 自己报的状态，和它写的那句原因（对方可控的数据）。 */
  turn?: TurnStatus;
  why?: string;
  turnAt?: number;
}

const ID_RE = /^[0-9a-f-]{36}$/;

export function spawnDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(ocsHome(env), "spawn");
}
const jobPath = (id: string, env?: NodeJS.ProcessEnv) => join(spawnDir(env), `${id}.job.json`);
const runPath = (id: string, env?: NodeJS.ProcessEnv) => join(spawnDir(env), `${id}.run.json`);
const statePath = (id: string, env?: NodeJS.ProcessEnv) => join(spawnDir(env), `${id}.state.json`);
const watchPath = (id: string, env?: NodeJS.ProcessEnv) => join(spawnDir(env), `${id}.watch`);
export const spawnLogPath = (id: string, env?: NodeJS.ProcessEnv) => join(spawnDir(env), `${id}.log`);

const mutePath = (id: string, env?: NodeJS.ProcessEnv) => join(spawnDir(env), `${id}.mute`);
const reportsPath = (id: string, env?: NodeJS.ProcessEnv) => join(spawnDir(env), `${id}.reports`);

function writePrivate(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, path);
}

export function saveSpawnState(state: SpawnState, env?: NodeJS.ProcessEnv): void {
  mkdirSync(spawnDir(env), { recursive: true, mode: 0o700 });
  writePrivate(statePath(state.id, env), state);
}

export function loadSpawnState(id: string, env?: NodeJS.ProcessEnv): SpawnState | null {
  if (!ID_RE.test(id)) return null;
  try {
    const value = JSON.parse(readFileSync(statePath(id, env), "utf8")) as SpawnState;
    return typeof value === "object" && value !== null && value.id === id && typeof value.wrapperPid === "number" ? value : null;
  } catch {
    return null;
  }
}

function isJob(value: unknown): value is SpawnJob {
  const j = value as Partial<SpawnJob> | null;
  return typeof j === "object" && j !== null && j.v === 1 && typeof j.id === "string" && ID_RE.test(j.id) &&
    typeof j.dir === "string" && (j.host === "claude" || j.host === "codex") && typeof j.prompt === "string" &&
    (j.spawner === null || typeof j.spawner === "string") && (j.sessionId === null || (typeof j.sessionId === "string" && ID_RE.test(j.sessionId))) &&
    LAUNCHERS.includes(j.launcher as Launcher) && (j.mode === null || typeof j.mode === "string") &&
    (j.lang === "en" || j.lang === "zh") && typeof j.ocsHome === "string";
}

/** Codex 没法预设会话 id：任务正文末尾带上这一行，按它认出我们开的那份记录。 */
export const spawnMarker = (id: string) => `[ocs-spawn ${id}]`;

export function createSpawnJob(input: Omit<SpawnJob, "v" | "id" | "created" | "sessionId">, env?: NodeJS.ProcessEnv): SpawnJob {
  const id = randomUUID();
  const job: SpawnJob = {
    v: 1, id, created: Date.now(), sessionId: input.host === "claude" ? randomUUID() : null, ...input,
    prompt: input.host === "codex" ? input.prompt + "\n\n" + spawnMarker(id) : input.prompt,
  };
  mkdirSync(spawnDir(env), { recursive: true, mode: 0o700 });
  writePrivate(jobPath(job.id, env), job);
  return job;
}

export function dropSpawnJob(id: string, env?: NodeJS.ProcessEnv): void {
  try { unlinkSync(jobPath(id, env)); } catch { /* claimed or gone */ }
}

/** 一次性认领：rename 成功的那个进程才跑。 */
export function claimSpawnJob(id: string, env?: NodeJS.ProcessEnv): SpawnJob | null {
  if (!ID_RE.test(id)) return null;
  try {
    renameSync(jobPath(id, env), runPath(id, env));
  } catch {
    return null;
  }
  return readClaimedJob(id, env);
}

/** 「谁来盯」只有一个：独占创建成功的那个进程。 */
export function claimSpawnWatch(id: string, env?: NodeJS.ProcessEnv): boolean {
  if (!ID_RE.test(id)) return false;
  try {
    writeFileSync(watchPath(id, env), String(process.pid), { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function readClaimedJob(id: string, env?: NodeJS.ProcessEnv): SpawnJob | null {
  try {
    const st = lstatSync(runPath(id, env));
    if (!st.isFile() || (typeof process.getuid === "function" && st.uid !== process.getuid())) return null;
    const job = JSON.parse(readFileSync(runPath(id, env), "utf8")) as unknown;
    return isJob(job) && job.id === id ? job : null;
  } catch {
    return null;
  }
}

/** 7 天前、包装进程已不在的残留文件。 */
export function pruneSpawnFiles(env?: NodeJS.ProcessEnv, now = Date.now()): void {
  let files: string[];
  try { files = readdirSync(spawnDir(env)); } catch { return; }
  for (const file of files) {
    const path = join(spawnDir(env), file);
    try {
      if (now - statSync(path).mtimeMs < 7 * 86_400_000) continue;
      const id = file.slice(0, 36);
      const state = loadSpawnState(id, env);
      if (state !== null && pidAlive(state.wrapperPid)) continue;
      unlinkSync(path);
    } catch { /* gone */ }
  }
}

export interface SpawnRecord { job: SpawnJob; state: SpawnState }

/** 全部 spawn（任务文件还在、已经起来的），新的在前。 */
export function listSpawns(env: NodeJS.ProcessEnv = process.env): SpawnRecord[] {
  let files: string[];
  try { files = readdirSync(spawnDir(env)); } catch { return []; }
  return files.filter((f) => f.endsWith(".state.json")).flatMap((f) => {
    const state = loadSpawnState(f.slice(0, 36), env);
    const job = state === null ? null : readClaimedJob(state.id, env);
    return state === null || job === null ? [] : [{ job, state }];
  }).sort((a, b) => b.state.started - a.state.started);
}

export const spawnMuted = (id: string, env?: NodeJS.ProcessEnv) => existsSync(mutePath(id, env));
/** `ocs unwatch`：不再通知；状态照记，`ocs spawned` 里仍看得到。 */
export function muteSpawn(id: string, env?: NodeJS.ProcessEnv): void {
  writeFileSync(mutePath(id, env), "", { mode: 0o600 });
}

export interface WorkerReport { at: number; level?: MessageLevel }

/** worker 自己给发起方发了一条、而且送到了（由发送命令当场记下，不去日志里猜是谁发的）。 */
export function recordWorkerReport(id: string, report: WorkerReport, env?: NodeJS.ProcessEnv): void {
  appendFileSync(reportsPath(id, env), JSON.stringify(report) + "\n", { mode: 0o600 });
}

function workerReports(id: string, env?: NodeJS.ProcessEnv): WorkerReport[] {
  try {
    return readFileSync(reportsPath(id, env), "utf8").split("\n").flatMap((line) => {
      try { const r = JSON.parse(line) as WorkerReport; return typeof r?.at === "number" ? [r] : []; } catch { return []; }
    });
  } catch { return []; }
}

/** 离这一轮结束不到这么久的消息，就当它是在报这一轮的结果。 */
export const REPORT_NEAR_END_MS = 2 * 60_000;

/**
 * 这一轮要不要省掉通知。开头说一句「开始了」不算报过；发过「要决定」、发过「结果」、或者最后一条紧挨着结束才算。
 * 状态是等用户 / 卡住时，早先发过的「结果」不算数：那不是在说它现在卡住了。
 */
export function suppressedByReport(reports: readonly WorkerReport[], from: number, end: number, status: TurnStatus): boolean {
  const stuck = status === "needs-user" || status === "blocked";
  return reports.some((r) => r.at >= from && r.at <= end + REPORT_NEAR_END_MS &&
    (r.level === "decision" || (r.level === "result" && !stuck) || end - r.at < REPORT_NEAR_END_MS));
}

function fileHead(path: string, bytes: number): string {
  try {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(bytes);
      const n = readSync(fd, buf, 0, bytes, 0);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

/** Windows：PATH 上的 <name>.exe 全路径；没有返回 null（不接受 .cmd / .bat）。 */
export function findExe(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? env.Path ?? "").split(";")) {
    if (dir === "") continue;
    const path = join(dir, name + ".exe");
    try { if (statSync(path).isFile()) return path; } catch { /* next */ }
  }
  return null;
}

export function pidAlive(pid: number | undefined): boolean {
  // kill(0, 0) 查的是自己的进程组，永远成功：没记下 pid 不等于活着。
  if (pid === undefined || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** PATH 上有没有这个可执行文件（Windows 按 PATHEXT）。 */
export function onPath(bin: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const exts = platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter((e) => e !== "") : [""];
  for (const dir of (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : delimiter)) {
    if (dir === "") continue;
    for (const ext of exts) {
      try {
        accessSync(join(dir, bin + ext.toLowerCase()), constants.X_OK);
        return true;
      } catch { /* next */ }
      if (ext !== "") {
        try { accessSync(join(dir, bin + ext), constants.X_OK); return true; } catch { /* next */ }
      }
    }
  }
  return false;
}

export interface LauncherEnv {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  has: (bin: string) => boolean;
  /** Rex 服务端在跑（装了但没开不算「看得见」）。 */
  rexUp: () => boolean;
  /** Ghostty 装了，而且能用脚本在新窗口里输入命令。 */
  ghostty: () => boolean;
}

/** 老版本的 Ghostty 没有脚本接口：看它自带的接口文件，不去启动它。 */
export function ghosttyTakesInput(app = "/Applications/Ghostty.app"): boolean {
  try { return readFileSync(join(app, "Contents", "Resources", "Ghostty.sdef"), "utf8").includes('name="initial input"'); } catch { return false; }
}

/** 选终端：Rex → 当前 tmux → macOS iTerm/Ghostty/Terminal → Windows Terminal → 后台 tmux → 无头。 */
export function pickLauncher(via: string | undefined, e: LauncherEnv): { ok: true; launcher: Launcher } | { ok: false; reason: "bad" | "unavailable" } {
  const available = (l: Launcher): boolean => {
    switch (l) {
      case "rex": return e.has("rex") && e.rexUp();
      case "tmux": return e.has("tmux");
      case "terminal": return e.platform === "darwin";
      case "iterm": return e.platform === "darwin" && existsSync("/Applications/iTerm.app");
      case "ghostty": return e.platform === "darwin" && e.ghostty();
      case "wt": return e.platform === "win32" && e.has("wt");
      case "headless": return true;
    }
  };
  if (via !== undefined) {
    if (!LAUNCHERS.includes(via as Launcher)) return { ok: false, reason: "bad" };
    return available(via as Launcher) ? { ok: true, launcher: via as Launcher } : { ok: false, reason: "unavailable" };
  }
  if (available("rex")) return { ok: true, launcher: "rex" };
  if (e.env.TMUX !== undefined && e.env.TMUX !== "" && e.has("tmux")) return { ok: true, launcher: "tmux" };
  if (e.platform === "darwin") {
    if (e.env.TERM_PROGRAM === "iTerm.app" && available("iterm")) return { ok: true, launcher: "iterm" };
    // cmux 也自称 ghostty。
    if (e.env.TERM_PROGRAM === "ghostty" && e.env.__CFBundleIdentifier !== "com.cmuxterm.app" && available("ghostty")) return { ok: true, launcher: "ghostty" };
    return { ok: true, launcher: "terminal" };
  }
  // Windows Terminal 还没在真机上验过：只在 --via wt 时用。
  if (e.has("tmux")) return { ok: true, launcher: "tmux" };
  return { ok: true, launcher: "headless" };
}

/** 终端标签：只用安全字符（tmux 会话名不能有 . 和 :）。 */
export function spawnLabel(dir: string, id: string): string {
  const base = basename(dir).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "dir";
  return `ocs-${base}-${id.slice(0, 4)}`;
}

const shq = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
const appleString = (s: string) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';

/**
 * 打开终端的命令。终端里只跑 `<ocs> _spawn-run <job id>`：任务正文不在这里出现。
 * 无头不走终端，返回 null。
 */
export function launchCommand(launcher: Launcher, self: readonly string[], id: string, dir: string, label: string, insideTmux: boolean, home: string,
  opts: { title?: string; rexSession?: RexSessionChoice } = {}): { cmd: string; args: string[] } | null {
  const run = [...self, SPAWN_RUN_COMMAND, id, home];
  switch (launcher) {
    case "rex":
      // 会话不存在就连同第一个标签一起建，不留一个空 shell 标签。
      if (opts.rexSession !== undefined && "create" in opts.rexSession) {
        return { cmd: "rex", args: ["session", "new", "--json", "--cwd", dir, `--window=${opts.title ?? label}`, opts.rexSession.create, "--", ...run] };
      }
      return { cmd: "rex", args: ["run", ...(opts.rexSession === undefined ? [] : ["-s", opts.rexSession.use]), "--focus=false", "--json", "--cwd", dir, "--label", label, "--", ...run] };
    case "tmux":
      return insideTmux
        ? { cmd: "tmux", args: ["new-window", "-d", "-P", "-F", "#{pane_id}", "-c", dir, "-n", opts.title ?? label, ...run] }
        : { cmd: "tmux", args: ["new-session", "-d", "-P", "-F", "#{pane_id}", "-s", label, "-n", opts.title ?? label, "-c", dir, ...run] };
    case "terminal":
      return { cmd: "osascript", args: ["-e", `tell application "Terminal" to do script ${appleString(run.map(shq).join(" "))}`] };
    case "iterm":
      return { cmd: "osascript", args: ["-e", [
        'tell application "iTerm"',
        "set w to (create window with default profile)",
        `tell current session of w to write text ${appleString(run.map(shq).join(" "))}`,
        "end tell",
      ].join("\n")] };
    case "ghostty":
      // 输入到它的 shell 里，不用 command：那样不经过用户的 shell 配置，PATH 上可能没有 claude / codex。
      return { cmd: "osascript", args: ["-e", [
        'tell application "Ghostty"',
        "set c to new surface configuration",
        `set initial input of c to ${appleString(run.map(shq).join(" "))} & linefeed`,
        "new window with configuration c",
        "end tell",
      ].join("\n")] };
    case "wt":
      return { cmd: "wt", args: ["-w", "new", "-d", dir, ...run] };
    case "headless":
      return null;
  }
}

/** 宿主命令行（argv 数组，正文在 `--` 之后）。ocs 从不自己加放行权限的参数。 */
export function hostArgv(job: Pick<SpawnJob, "host" | "launcher" | "sessionId" | "mode" | "prompt">): string[] {
  const headless = job.launcher === "headless";
  if (job.host === "claude") {
    return ["claude", ...(headless ? ["-p"] : []), ...(job.sessionId === null ? [] : ["--session-id", job.sessionId]),
      ...(job.mode === null ? [] : ["--permission-mode", job.mode]), "--", job.prompt];
  }
  return ["codex", ...(headless ? ["exec"] : []), "--", job.prompt];
}

/** 打开终端后能看它屏幕的命令。 */
export function screenCommand(launcher: Launcher, opened: string | null, label: string, insideTmux: boolean): string | null {
  if (launcher === "rex" && opened !== null) return `rex capture -b ${opened} --trim`;
  if (launcher === "tmux" && opened !== null) return insideTmux ? `tmux capture-pane -p -t ${opened}` : `tmux attach -t ${label}`;
  return null;
}

export type RexSessionChoice = { use: string } | { create: string };
interface RexOpened { window_id?: string; block_ids?: string[] }

/** 标签名 / 会话名：一行、去掉控制字符、最多 60 个字符；什么都不剩返回 null。 */
export function cleanTitle(text: string): string | null {
  const flat = [...text.replace(/[\p{Cc}\s]+/gu, " ").trim()].slice(0, 60).join("").trim();
  return flat === "" ? null : flat;
}

/**
 * `--rex-session <id|名字>` 对应哪个会话。完整 id 或列表里显示的 6 位短 id 只用已有的；名字唯一就用它，
 * 没有就新建。重名不猜。
 */
export function chooseRexSession(want: string, sessions: readonly { session_id: string; label: string | null }[]): RexSessionChoice | { error: "ambiguous" | "missing" | "bad" } {
  const byId = sessions.find((s) => s.session_id === want);
  if (byId !== undefined) return { use: byId.session_id };
  if (want.startsWith("session:")) return { error: "missing" };
  const byLabel = sessions.filter((s) => s.label === want);
  if (byLabel.length === 1) return { use: byLabel[0]!.session_id };
  if (byLabel.length > 1) return { error: "ambiguous" };
  const byShort = /^[0-9a-f]{6,}$/.test(want) ? sessions.filter((s) => s.session_id.endsWith(want)) : [];
  if (byShort.length === 1) return { use: byShort[0]!.session_id };
  if (byShort.length > 1) return { error: "ambiguous" };
  return want.startsWith("-") || cleanTitle(want) !== want ? { error: "bad" } : { create: want };
}

export function listRexSessions(): { session_id: string; label: string | null }[] | null {
  const r = spawnSync("rex", ["session", "list", "--json"], { encoding: "utf8", timeout: 10_000 });
  try {
    const list = (JSON.parse(r.stdout) as { sessions?: { session_id?: unknown; label?: unknown }[] | null }).sessions ?? [];
    return list.flatMap((s) => typeof s.session_id === "string" ? [{ session_id: s.session_id, label: typeof s.label === "string" ? s.label : null }] : []);
  } catch {
    return null;
  }
}

/** Rex 默认把标签叫「Window 4ddce93e」；用新块认标签所在的会话，不碰会话名。 */
export function renameRexWindow(window: string, block: string, title: string): boolean {
  return spawnSync("rex", ["window", "rename", "-s", block, "--", window, title], { stdio: "ignore", timeout: 10_000 }).status === 0;
}

/** 跑终端命令；Rex 返回新块 id（和标签 id），tmux 返回 pane id。 */
export function openTerminal(cmd: { cmd: string; args: string[] }, launcher: Launcher): { ok: true; opened: string | null; window?: string } | { ok: false; detail: string } {
  const r = spawnSync(cmd.cmd, cmd.args, { encoding: "utf8", timeout: 15_000, windowsHide: true });
  if (r.error !== undefined) return { ok: false, detail: r.error.message };
  if (r.status !== 0) return { ok: false, detail: (r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 300) };
  if (launcher === "rex") {
    try {
      const out = JSON.parse(r.stdout) as RexOpened & { initial_windows?: RexOpened[] };
      const { window_id: window, block_ids: blocks } = out.initial_windows?.[0] ?? out;
      return { ok: true, opened: typeof blocks?.[0] === "string" ? blocks[0] : null, ...(typeof window === "string" ? { window } : {}) };
    } catch {
      return { ok: true, opened: null };
    }
  }
  if (launcher === "tmux") return { ok: true, opened: r.stdout.trim() || null };
  return { ok: true, opened: null };
}

/** 无头：直接在后台起包装进程（它再起宿主，输出进日志）。 */
export function startHeadless(id: string, dir: string, env: NodeJS.ProcessEnv): void {
  const [cmd, ...args] = selfCommand();
  const clean = spawnChildEnv(env, ocsHome(env));
  // 无头不在任何终端里：别带着发起方的终端身份。
  for (const key of Object.keys(clean)) if (/^(REX_|TMUX)/.test(key)) delete clean[key];
  const child = spawnDetached(cmd!, [...args, SPAWN_RUN_COMMAND, id, ocsHome(env)], { cwd: dir, stdio: "ignore", env: clean, windowsHide: true });
  child.unref();
}

/** 包装进程自己所在的屏幕，只按它是怎么开的来认：环境里的 REX_BLOCK / TMUX_PANE 可能是从发起方
 * （或启动 tmux 服务端的那个面板）继承来的，读它会把别人的屏幕当成新会话的发进通知。 */
export function screenOf(launcher: Launcher, env: NodeJS.ProcessEnv): { screen?: SpawnScreen } {
  if (launcher === "rex" && env.REX_BLOCK) return { screen: { kind: "rex", block: env.REX_BLOCK } };
  if (launcher === "tmux" && env.TMUX_PANE) return { screen: { kind: "tmux", pane: env.TMUX_PANE } };
  return {};
}

/** 包装进程 / 宿主的环境：去掉会话身份（否则新会话把发起方当成「自己」），钉住 OCS_HOME。 */
export function spawnChildEnv(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const clean = stripSessionEnv(env);
  for (const key of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SESSION_ID", "OCS_NAME", "ANTIGRAVITY_CONVERSATION_ID", "HERMES_UI_SESSION_ID"]) delete clean[key];
  clean.OCS_HOME = home;
  return clean;
}

/** 等包装进程在终端里起来（它一起来就写状态文件）。 */
export async function waitForSpawnState(id: string, ms: number, env?: NodeJS.ProcessEnv, until: (s: SpawnState) => boolean = () => true): Promise<SpawnState | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const state = loadSpawnState(id, env);
    if (state !== null && until(state)) return state;
    if (Date.now() >= deadline) return state;
    await new Promise((r) => setTimeout(r, 250));
  }
}

// ---- 包装进程：盯状态，只通知一次 ----

export const NO_SESSION_MS = 45_000;
export const WAITING_MS = 10_000;
export const IDLE_SETTLE_MS = 3_000;
export const NEVER_WORKED_MS = 90_000;

export interface SpawnWatch {
  since: number;
  worked: boolean;
  /** 第一次看到会话的时刻：「一直没干活」从这里算，不从起进程算（停在信任提示上的时间不算）。 */
  seenSince?: number;
  busySince?: number;
  waitingSince?: number;
  idleSince?: number;
  /** 第一轮已经报过：之后只在又干过活时才报，「一直没干活」不再算。 */
  later?: boolean;
  /** 这次停下已经报过；离开 waiting 就清掉，下一个提示重新报。 */
  told?: boolean;
}

export type SpawnObs = { exited: true; code: number | null } | { exited: false; session: "none" | "busy" | "idle" | "waiting" | "other" };

/**
 * 一步判定。满足下面任一条就返回要发的通知：退出；一直没有会话（信任文件夹？）；waiting 持续一会儿；
 * 干过活之后空闲稳定下来；一直没干活也一直空闲。报完空闲由调用方用 nextRound 重新开始。
 */
export function spawnStep(w: SpawnWatch, obs: SpawnObs, now: number): { watch: SpawnWatch; fire: SpawnEventKind | null } {
  if (obs.exited) return { watch: w, fire: "exited" };
  const s = obs.session;
  if (s === "none") {
    const fire = w.seenSince === undefined && w.told !== true && now - w.since >= NO_SESSION_MS;
    return { watch: fire ? { ...w, told: true } : w, fire: fire ? "no-session" : null };
  }
  const keep = { since: w.since, worked: w.worked, seenSince: w.seenSince ?? now, ...(w.busySince === undefined ? {} : { busySince: w.busySince }), ...(w.later === true ? { later: true } : {}) };
  if (s === "busy") return { watch: { ...keep, worked: true, busySince: w.busySince ?? now }, fire: null };
  if (s === "waiting") {
    const waitingSince = w.waitingSince ?? now;
    const told = w.waitingSince !== undefined && w.told === true;
    const fire = !told && now - waitingSince >= WAITING_MS;
    return { watch: { ...keep, worked: true, waitingSince, busySince: w.busySince ?? now, ...(told || fire ? { told: true } : {}) }, fire: fire ? "waiting" : null };
  }
  if (s === "idle") {
    if (!w.worked) return { watch: keep, fire: w.later !== true && now - keep.seenSince >= NEVER_WORKED_MS ? "idle" : null };
    const idleSince = w.idleSince ?? now;
    return { watch: { ...keep, idleSince }, fire: now - idleSince >= IDLE_SETTLE_MS ? "idle" : null };
  }
  return { watch: keep, fire: null };
}

/** 报完一轮空闲：等它再干活。 */
export const nextRound = (now: number): SpawnWatch => ({ since: now, seenSince: now, worked: false, later: true });

/** 停在启动提示上 / 权限提示：只有用户能处理。 */
export const PERSON_EVENTS: ReadonlySet<SpawnEventKind> = new Set(["no-session", "waiting"]);

/** 屏幕尾巴：rex / tmux 能读就读，失败就没有。 */
export function captureScreen(screen: SpawnScreen | undefined): string | null {
  if (screen === undefined) return null;
  const r = screen.kind === "rex"
    ? spawnSync("rex", ["capture", "-b", screen.block, "--trim"], { encoding: "utf8", timeout: 5000 })
    : spawnSync("tmux", ["capture-pane", "-p", "-t", screen.pane], { encoding: "utf8", timeout: 5000 });
  if (r.status !== 0 || typeof r.stdout !== "string") return null;
  return r.stdout;
}

/** 最后几行非空内容。 */
export function tailLines(text: string, lines = 15): string {
  return text.split("\n").map((l) => l.replace(/\s+$/, "")).filter((l) => l !== "").slice(-lines).join("\n");
}

const quote = (text: string, bytes: number) => truncateUtf8(neutralizeWakeBody(text), bytes).split("\n").map((l) => "> " + l).join("\n");

/** 发给发起方的那一条通知（≤4096B：唤醒正文逐字内联的上限）。 */
export function spawnNotice(M: SpawnMessages, kind: SpawnEventKind, p: {
  host: SpawnHost; address: string | null; dir: string; detail: string; reply: string | null; screen: string | null;
  /** 会话已经登记（ocs peek 才找得到它）。 */
  registered?: boolean;
  /** 空闲时：它自己报的状态和原因。 */
  status?: TurnStatus;
  why?: string;
  held?: NonNullable<SpawnState["held"]>;
}): string {
  const parts = [M.event(kind, p.host, p.address ?? M.noAddress, p.dir, p.detail, p.status ?? "unknown")];
  if (p.why !== undefined && p.why.trim() !== "") parts.push(quote(oneLine(p.why, 300), 900));
  if (p.held) parts.push(M.repeated(p.held.count), quote(oneLine(`[${p.held.status}] ${p.held.why}`, 320), 960));
  parts.push(kind === "exited" || kind === "failed" ? M.last(p.registered === false ? null : p.address) : M.more(p.registered === false ? null : p.address));
  if (p.reply !== null && p.reply.trim() !== "") parts.push("", M.lastReply, quote(p.reply, 1200));
  if (p.screen !== null && p.screen.trim() !== "") parts.push("", M.lastScreen, quote(p.screen, 1200));
  return truncateUtf8(parts.join("\n"), 3900);
}

export interface SpawnRunDeps {
  /** 观测宿主会话（测试替换）。 */
  observe?: (job: SpawnJob, state: SpawnState) => "none" | "busy" | "idle" | "waiting" | "other";
  notify?: (spawner: string, body: string, env: NodeJS.ProcessEnv, level: MessageLevel) => Promise<NoticeResult>;
  /** 最近一轮（测试替换）。 */
  turn?: (job: SpawnJob, state: SpawnState) => LastTurn | null;
  pollMs?: number;
  /** Rex 面板还在不在（测试替换）。 */
  rexBlock?: (block: string) => "open" | "closed" | "down";
}

function observeClaude(job: SpawnJob, state: SpawnState, env: NodeJS.ProcessEnv): "none" | "busy" | "idle" | "waiting" | "other" {
  if (state.childPid === undefined) return "none";
  const r = resolveSessionSocketByPid(state.childPid, { expectSessionId: job.sessionId, env });
  if (!r.ok) return "none";
  const s = r.session.status;
  return s === "busy" || s === "idle" || s === "waiting" ? s : "other";
}

function observeCodex(job: SpawnJob, state: SpawnState, known: ReadonlySet<string>, env: NodeJS.ProcessEnv): "none" | "busy" | "idle" | "other" {
  if (state.threadId === undefined) {
    // 只认「包装进程起来之后新出现、工作目录就是这个目录」的唯一一份记录；两份以上不猜。
    // 只认任务正文里带着本次 job 标记的那份：同一目录里别人刚开的 Codex 不会被认成我们的。
    const marker = spawnMarker(job.id);
    const fresh = listCodexSessions(codexSessionsRoot(env), { cwd: job.dir, limit: 50 })
      .filter((s) => !known.has(s.threadId) && fileHead(s.path, 512 * 1024).includes(marker));
    if (fresh.length !== 1) return "none";
    state.threadId = fresh[0]!.threadId;
    saveSpawnState(state, env);
  }
  const path = sessionRecordPath({ kind: "codex", threadId: state.threadId }, env);
  if (path === null) return "none";
  return codexTaskState(readRecordTail(path, 256 * 1024)) ?? "other";
}

function spawnRecordPath(job: SpawnJob, state: SpawnState, env: NodeJS.ProcessEnv): string | null {
  const source = job.host === "claude"
    ? (job.sessionId === null ? null : { kind: "claude" as const, sessionId: job.sessionId })
    : (state.threadId === undefined ? null : { kind: "codex" as const, threadId: state.threadId });
  return source === null ? null : sessionRecordPath(source, env);
}

function lastReply(job: SpawnJob, state: SpawnState, env: NodeJS.ProcessEnv): string | null {
  const path = spawnRecordPath(job, state, env);
  return path === null ? null : lastAssistantText(job.host, readRecordTail(path, 256 * 1024));
}

export function spawnAddress(job: Pick<SpawnJob, "host" | "sessionId">, state: Pick<SpawnState, "threadId"> | null): string | null {
  if (job.host === "claude") return claudeShortId(job.sessionId);
  return state?.threadId !== undefined ? codexShortId(state.threadId) : null;
}

/** `ocs dm --as spawn`：普通投递规则（落盘、回执、停靠）都照旧。 */
type NoticeResult = number | null | "not-started";
function notifyByDm(spawner: string, body: string, env: NodeJS.ProcessEnv, level: MessageLevel): Promise<NoticeResult> {
  const [cmd, ...args] = selfCommand();
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd!, [...args, "dm", "--as", "spawn", "--as-" + level, "--json", "--", spawner, body], { env, stdio: "ignore", windowsHide: true });
    } catch { resolve("not-started"); return; }
    const timer = setTimeout(() => { child.kill(); resolve(null); }, 90_000);
    child.on("error", () => { clearTimeout(timer); resolve(child.pid === undefined ? "not-started" : null); });
    child.on("close", (code) => { clearTimeout(timer); resolve(code); });
  });
}

interface NoticeInfo { status?: TurnStatus; why?: string; reply?: string | null }
type Notify = (kind: SpawnEventKind, detail: string, level: MessageLevel, info?: NoticeInfo) => Promise<void>;

/** 发之前先落盘。不发给谁（--no-report、ocs unwatch）也照样记状态。 */
function noticeSender(job: SpawnJob, state: SpawnState, env: NodeJS.ProcessEnv, deps: SpawnRunDeps): Notify {
  const M = spawnMessages(job.lang);
  return async (kind, detail, level, info = {}) => {
    state.notice = kind;
    state.noticeExit = null;
    saveSpawnState(state, env);
    if (job.spawner === null || spawnMuted(job.id, env)) return;
    const screen = state.screen !== undefined ? captureScreen(state.screen)
      : state.log !== undefined ? (() => { try { return readFileSync(state.log, "utf8").slice(-8000); } catch { return null; } })() : null;
    const body = spawnNotice(M, kind, {
      ...(state.held ? { held: state.held } : {}),
      host: job.host, address: spawnAddress(job, state), dir: job.dir, detail, registered: kind !== "no-session" && kind !== "failed",
      ...(info.status === undefined ? {} : { status: info.status }), ...(info.why === undefined ? {} : { why: info.why }),
      reply: kind === "failed" || kind === "no-session" ? null : info.reply === undefined ? lastReply(job, state, env) : info.reply,
      screen: screen === null ? null : tailLines(screen),
    });
    const send = deps.notify ?? notifyByDm;
    let result = await send(job.spawner, body, env, level);
    // A nonzero exit or timeout can follow a stored DM. Only a failed spawn proves nothing was sent.
    if (result === "not-started" && kind === "exited" && state.held) {
      await new Promise<void>(resolve => setTimeout(resolve, 250));
      if (!spawnMuted(job.id, env)) result = await send(job.spawner, body, env, level);
    }
    state.noticeExit = result === "not-started" ? null : result;
    if (state.noticeExit === 0) {
      delete state.held;
      if (kind === "idle") state.roundReported = true;
    }
    saveSpawnState(state, env);
  };
}

/** 读最近一轮；记录没变就不重读。 */
function turnReader(job: SpawnJob, state: SpawnState, env: NodeJS.ProcessEnv, deps: SpawnRunDeps): () => LastTurn | null {
  if (deps.turn !== undefined) return () => deps.turn!(job, state);
  let stamp = "";
  let turn: LastTurn | null = null;
  return () => {
    const path = spawnRecordPath(job, state, env);
    if (path === null) return null;
    try {
      const st = statSync(path);
      const now = `${path}:${st.size}:${st.mtimeMs}`;
      if (now !== stamp) { turn = lastTurn(job.host, readRecordTail(path, 1024 * 1024), job.prompt); stamp = now; }
    } catch { return null; }
    return turn;
  };
}

/**
 * 盯到宿主退出为止，返回退出码（不是宿主父进程的 watcher 拿不到，为 null）。
 * `exit()`：宿主已退出就返回 { code }，"unsure" 是进程没了但可能马上接回来（Rex 重启）；`exited` 只用来提前醒来，没有就按 pollMs 轮询。
 */
async function watchHost(job: SpawnJob, state: SpawnState, known: ReadonlySet<string>, env: NodeJS.ProcessEnv, deps: SpawnRunDeps,
  notify: Notify, exit: () => { code: number | null } | "unsure" | null, exited?: Promise<void>): Promise<number | null> {
  const M = spawnMessages(job.lang);
  const pollMs = deps.pollMs ?? 2000;
  const readTurn = turnReader(job, state, env, deps);
  // 重新起来的 watcher 接着数，不把第一轮再报一遍。
  // 0.9.52 开的会话没记轮数，报过空闲的同样算报过。
  if ((state.rounds ?? 0) === 0 && state.notice === "idle") {
    state.rounds = 1;
    const id = readTurn()?.id;
    if (id != null) state.turnId = id;
  }
  let watch: SpawnWatch = (state.rounds ?? 0) > 0 ? nextRound(Date.now()) : { since: Date.now(), worked: false };
  let gone = exit();
  while (gone === null || gone === "unsure") {
    const tick = new Promise<void>((r) => setTimeout(r, pollMs));
    await (exited === undefined ? tick : Promise.race([exited, tick]));
    gone = exit();
    if (gone !== null) continue;
    const now = Date.now();
    const session = deps.observe !== undefined ? deps.observe(job, state)
      : job.host === "claude" ? observeClaude(job, state, env) : observeCodex(job, state, known, env);
    // 两次查看之间就跑完的一轮看不到 busy：记录里多了一条回复也算干过活。
    if (session === "idle" && watch.later === true && !watch.worked) {
      const turn = readTurn();
      if (turn !== null && turn.id !== null && turn.id !== state.turnId) watch = { ...watch, worked: true, busySince: turn.startedAt ?? now };
    }
    const step = spawnStep(watch, { exited: false, session }, now);
    watch = step.watch;
    if (step.fire === "waiting") await notify("waiting", "", "decision");
    else if (step.fire === "no-session") await notify("no-session", formatDuration(now - watch.since), "decision");
    else if (step.fire === "idle") {
      const turn = readTurn();
      const { status, why } = parseTurnStatus(turn?.reply ?? null);
      const from = watch.busySince ?? watch.since;
      const detail = watch.busySince === undefined ? "" : M.busyFor(formatDuration(now - from));
      const first = (state.rounds ?? 0) === 0;
      // A missing or clipped reason cannot prove two rounds mean the same thing.
      const repeat = state.roundReported === true && status !== "unknown" && why.trim() !== "" &&
        why.length < 300 && status === state.turn && why === state.why &&
        (!state.held || (state.held.status === status && state.held.why === why));
      const reported = suppressedByReport(workerReports(job.id, env), from - 5_000, watch.idleSince ?? now, status);
      state.roundReported = reported || repeat;
      if (repeat && !reported) state.held = { count: (state.held?.count ?? 0) + 1, status, why };
      state.rounds = (state.rounds ?? 0) + 1;
      state.turn = status;
      state.why = why;
      state.turnAt = watch.idleSince ?? now;
      if (turn?.id != null) state.turnId = turn.id;
      saveSpawnState(state, env);
      if (!state.roundReported) {
        // 用户自己在那个标签里聊的一轮：他就在场，不用立刻叫醒发起方。
        const level = turn?.human === true && !first ? "fyi" : status === "needs-user" || status === "blocked" ? "decision" : "result";
        await notify("idle", detail, level, { status, why, reply: turn?.reply ?? null });
      }
      watch = nextRound(Date.now());
    }
  }
  // 无待报内容且上一轮已经报过时，正常退出不重复通知。退得太快的 Codex 先认出是哪份记录，通知里才有地址和回复。
  if (job.host === "codex" && state.threadId === undefined && deps.observe === undefined) observeCodex(job, state, known, env);
  if (watch.later !== true || watch.worked || state.held || (gone.code != null && gone.code !== 0)) await notify("exited", M.exitCode(gone.code), "result");
  state.exited = true;
  state.exitCode = gone.code;
  state.turnAt = Date.now();
  saveSpawnState(state, env);
  return gone.code;
}

/** execve 一次能带的参数上限远大于这个（Linux 单个参数 128 KiB、macOS 总共 1 MiB）；更长的任务走父进程模式，起不来能报错。 */
const EXEC_ARG_MAX_BYTES = 96 * 1024;

/** POSIX：PATH 上可执行的普通文件（和 execvp 的找法一致，只认绝对目录）。 */
function findExecutable(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch { /* next */ }
  }
  return null;
}

function enterDir(dir: string): boolean {
  try { process.chdir(dir); return true; } catch { return false; }
}

/** Bun 自己忽略 SIGPIPE，「忽略」会带过 execve：宿主和它起的每条管道都会跟着变样，exec 之前复原。 */
function restoreSigpipe(): boolean {
  try {
    const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { signal: { args: ["i32", "u64"], returns: "u64" } });
    return BigInt(lib.symbols.signal(13, 0n)) !== 0xffffffffffffffffn;
  } catch {
    return false;
  }
}

/** 派出 `_spawn-watch`，等它认领。经 sh 转一手让它归 init 管：直接派的话，exec 之后它就成了宿主的子进程。 */
async function startSpawnWatcher(id: string, home: string, env: NodeJS.ProcessEnv, orWatchHere = true): Promise<boolean> {
  const started = await new Promise<boolean>((resolve) => {
    const child = spawnDetached("/bin/sh", ["-c", '"$@" </dev/null >/dev/null 2>&1 &', "sh", ...selfCommand(), SPAWN_WATCH_COMMAND, id, home], { cwd: "/", env, stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
  for (const deadline = Date.now() + 5000; started && Date.now() < deadline;) {
    if (existsSync(watchPath(id, env))) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  // 超时：自己抢下「盯」的位置，晚到的 watcher 认领不到就退出。抢不到说明它刚好到了。
  return orWatchHere ? !claimSpawnWatch(id, env) : false;
}

/** `ocs _spawn-watch <id> <home>`：脱离终端，盯已经 exec 成宿主的那个 pid，规则和父进程模式一样。 */
export async function runSpawnWatch(id: string, home: string, baseEnv: NodeJS.ProcessEnv = process.env, deps: SpawnRunDeps = {}): Promise<number> {
  if (!isAbsolute(home)) return 2;
  const env = { ...baseEnv, OCS_HOME: home };
  const job = readClaimedJob(id, env);
  const state = loadSpawnState(id, env);
  if (job === null || state === null || state.childPid === undefined) return 2;
  // 先记下已有的 Codex 记录再认领：认领之后宿主才会起来。
  const known = new Set(job.host === "codex" ? listCodexRolloutFiles(codexSessionsRoot(env)).map((f) => f.threadId) : []);
  if (!claimSpawnWatch(id, env)) return 0;
  state.watcherPid = process.pid;
  saveSpawnState(state, env);
  // 面板状态变了就重新计时：Rex 刚起来、还没恢复面板的那一刻也会报「面板没了」。
  let gone: { block: "open" | "closed" | "down"; since: number } | undefined;
  await watchHost(job, state, known, env, deps, noticeSender(job, state, env, deps), () => {
    if (pidAlive(state.childPid!)) { gone = undefined; return null; }
    if (job.host !== "claude" || state.screen?.kind !== "rex") return { code: null };
    // Rex 服务端重启会先结束宿主，再在同一个面板里用 claude --resume 接回同一个会话：那不是退出。
    const back = listNativeSessions(env).find((s) => s.sessionId === job.sessionId && s.pid !== state.childPid);
    if (back !== undefined) {
      gone = undefined;
      state.childPid = state.wrapperPid = back.pid;
      saveSpawnState(state, env);
      return null;
    }
    const block = (deps.rexBlock ?? rexBlockState)(state.screen.block);
    const now = Date.now();
    if (gone?.block !== block) gone = { block, since: now };
    return now - gone.since < resumeGraceMs(block) ? "unsure" : { code: null };
  });
  return 0;
}

/**
 * 盯的进程没了（电脑重启、被杀）、会话还在：重新派一个。先在锁里确认占位文件写的就是那个死掉的 pid 再挪开，
 * 所以同时来几个也只会有一个新的。没有 watcher 的（无头、Windows，包装进程自己盯）救不了。
 */
export async function reviveSpawnWatch(id: string, env: NodeJS.ProcessEnv = process.env, start: typeof startSpawnWatcher = startSpawnWatcher): Promise<boolean> {
  const needed = (): boolean => {
    const state = loadSpawnState(id, env);
    if (state === null || state.exited === true || state.watcherPid === undefined || pidAlive(state.watcherPid)) return false;
    if (!pidAlive(state.childPid) && !listNativeSessions(env).some((s) => s.sessionId !== null && s.sessionId === state.sessionId)) return false;
    try { return readFileSync(watchPath(id, env), "utf8") === String(state.watcherPid); } catch { return false; }
  };
  if (process.platform === "win32" || !needed()) return false;
  let unlock: () => void;
  try { unlock = acquireLock(join(spawnDir(env), `${id}.revive.lock`), env); } catch { return false; }
  try {
    if (!needed()) return false;
    unlinkSync(watchPath(id, env));
    return await start(id, ocsHome(env), spawnChildEnv(env, ocsHome(env)), false);
  } finally {
    unlock();
  }
}

/**
 * 宿主没了之后还等多久。面板已关就是真退出，但 Rex 关停途中也会先报面板没了再断开（真机见过），所以过几秒
 * 再认；面板还在，等 Rex 把它接回来；Rex 没在跑，等它起来。
 */
export function resumeGraceMs(block: "open" | "closed" | "down"): number {
  return block === "closed" ? 8_000 : block === "open" ? 60_000 : 600_000;
}

function rexBlockState(block: string): "open" | "closed" | "down" {
  const ok = (...args: string[]) => spawnSync("rex", ["--autostart=false", ...args], { stdio: "ignore", timeout: 5000 }).status === 0;
  if (ok("block", "inspect", block, "--json")) return "open";
  return ok("ls") ? "closed" : "down";
}

/** `ocs _spawn-run <id>`：在终端里（或后台）跑宿主。可见终端里换成宿主本身（不返回），否则盯着它并返回它的退出码。 */
export async function runSpawnRun(id: string, home: string | undefined, baseEnv: NodeJS.ProcessEnv = process.env, deps: SpawnRunDeps = {}): Promise<number> {
  // 终端（rex / tmux / Terminal）不继承发起方的环境：数据目录由 spawn 作为参数传进来。
  if (home !== undefined && !isAbsolute(home)) return 2;
  const env = home === undefined ? baseEnv : { ...baseEnv, OCS_HOME: home };
  const job = claimSpawnJob(id, env);
  if (job === null) {
    console.error(spawnMessages(env.OCS_LANG === "en" ? "en" : "zh").claimed);
    return 2;
  }
  const M = spawnMessages(job.lang);
  const childEnv = spawnChildEnv(env, job.ocsHome);
  const headless = job.launcher === "headless";
  const state: SpawnState = {
    id, wrapperPid: process.pid, started: Date.now(), host: job.host, dir: job.dir, sessionId: job.sessionId,
    ...screenOf(job.launcher, env),
    ...(headless ? { log: spawnLogPath(id, childEnv) } : {}),
  };
  const known = new Set(job.host === "codex" ? listCodexRolloutFiles(codexSessionsRoot(env)).map((f) => f.threadId) : []);
  saveSpawnState(state, childEnv);
  const notify = noticeSender(job, state, childEnv, deps);

  const argv = hostArgv(job);
  if (process.platform === "win32") {
    // 只直接起 .exe：.cmd / .bat 要过 cmd.exe，会重新解析任务正文（铁律 18 同一理由）。
    const exe = findExe(argv[0]!, childEnv);
    if (exe === null) {
      const detail = spawnMessages(job.lang).winExeOnly(argv[0]!);
      state.error = detail;
      saveSpawnState(state, childEnv);
      console.error(M.failedInPane(detail));
      await notify("failed", detail, "decision");
      return 1;
    }
    argv[0] = exe;
  }
  // 交互终端里 Ctrl-C 会发给整个前台进程组，关面板会发 SIGHUP：包装进程不能先死，否则通知就丢了。
  // 宿主自己照样收到这些信号并退出，包装进程看到它退出再发「退出了」。
  const ignore = () => {};
  let forwardTerm: (() => void) | null = null;
  // SIGINT / SIGHUP 按进程组发，宿主自己会收到；SIGTERM 常常只发给包装进程，宿主起来后转给它（见下）。
  const SIGNALS = process.platform === "win32" ? ["SIGINT"] as const : ["SIGINT", "SIGHUP", "SIGTERM"] as const;
  for (const sig of SIGNALS) process.on(sig, ignore);
  // 换成宿主本身（#149）。execve 失败会直接中止进程，所以先把会失败的情况挡在前面，交给下面的父进程模式去报。
  const file = headless || process.platform === "win32" || typeof process.execve !== "function" ? null : findExecutable(argv[0]!, childEnv);
  if (file !== null && Buffer.byteLength(argv.join(" ")) <= EXEC_ARG_MAX_BYTES && home !== undefined && enterDir(job.dir)) {
    state.childPid = process.pid;
    saveSpawnState(state, childEnv);
    if (await startSpawnWatcher(id, home, childEnv)) {
      // 从这里起状态文件归 watcher 写。
      restoreSigpipe();
      process.execve!(file, argv, childEnv as Record<string, string>);
    }
    delete state.childPid;
  }
  let logFd: number | null = null;
  if (headless) logFd = openSync(state.log!, "a", 0o600);
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd: job.dir, env: childEnv, windowsHide: headless,
    stdio: logFd === null ? "inherit" : ["ignore", logFd, logFd],
  });
  const started = await new Promise<Error | null>((resolve) => {
    child.once("spawn", () => resolve(null));
    child.once("error", (error) => resolve(error));
  });
  if (started !== null) {
    state.error = started.message;
    saveSpawnState(state, childEnv);
    console.error(M.failedInPane(started.message));
    await notify("failed", started.message, "decision");
    for (const sig of SIGNALS) process.off(sig, ignore);
    return 1;
  }
  state.childPid = child.pid;
  saveSpawnState(state, childEnv);
  if (process.platform !== "win32") {
    process.off("SIGTERM", ignore);
    process.on("SIGTERM", forwardTerm = () => { try { child.kill("SIGTERM"); } catch { /* already gone */ } });
  }
  let exit: { code: number | null } | null = null;
  const exited = new Promise<void>((resolve) => child.once("exit", (code) => { exit = { code }; resolve(); }));
  const code = await watchHost(job, state, known, childEnv, deps, notify, () => exit, exited);
  for (const sig of SIGNALS) process.off(sig, ignore);
  if (forwardTerm !== null) process.off("SIGTERM", forwardTerm);
  return code ?? 1;
}

/** 这个 pid 是不是 spawn 当时起的进程：起得比 spawn 晚很多就不是（pid 被别人用了，或者会话是后来接回来的）。查不出按是。 */
function startedWith(pid: number, spawned: number): boolean {
  if (process.platform === "win32") return true;
  // etime 是已运行多久（[[dd-]hh:]mm:ss），不受时区和语言影响。
  const r = spawnSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec((r.stdout ?? "").trim());
  if (m === null) return true;
  const [d, h, min, s] = m.slice(1).map((n) => Number(n ?? 0));
  return Date.now() - (((d! * 24 + h!) * 60 + min!) * 60 + s!) * 1000 - spawned < 60_000;
}

/** 列表里怎么称呼这件事：--title，没给就取任务正文的第一句。 */
export function spawnName(job: Pick<SpawnJob, "title" | "prompt">): string {
  const task = job.prompt.split("\n---\n")[0]!;
  const line = task.split("\n").map((l) => oneLine(l, 1000).replace(/^[#>*\s-]+/, "")).find((l) => l !== "" && !l.startsWith("[ocs-spawn ")) ?? "";
  return oneLine(job.title ?? (/^.*?(?:[。！？]|[.!?](?=\s|$))/.exec(line)?.[0] ?? line).replace(/[。.]$/, ""), 60);
}

/** 等用户的最前，卡住的其次，其余照原来的顺序；已退出的不提前。 */
export function urgentFirst(entries: readonly SpawnedEntry[]): SpawnedEntry[] {
  const rank = (e: SpawnedEntry) => (e.state === "needs-user" ? 0 : e.state === "blocked" ? 1 : 2);
  return [...entries].sort((a, b) => rank(a) - rank(b));
}

export type SpawnedState = "starting" | "working" | "exited" | TurnStatus;
export interface SpawnedEntry {
  unconfirmedSummary?: NonNullable<SpawnState["held"]>;
  id: string; address: string | null; name: string; host: SpawnHost; dir: string; state: SpawnedState;
  /** 已退出的：最后一轮记下的状态；没记过为 null。没退出的也是 null。 */
  last: TurnStatus | null;
  /** 它在等什么（已退出的：最后一轮说的）：worker 自己写的那句（对方可控的数据）；prompt = 终端里开着提示。 */
  why: string; prompt: boolean;
  /** 进入现在这个状态多久了；不知道为 null。 */
  sinceMs: number | null;
  started: number; rounds: number; watching: boolean; muted: boolean; spawner: string | null;
}

/** `ocs spawned` 的一行：此刻的忙闲看宿主，空闲时的状态看最近一轮记下的。 */
export function spawnedEntry({ job, state }: SpawnRecord, env: NodeJS.ProcessEnv = process.env, now = Date.now(), observe?: SpawnRunDeps["observe"]): SpawnedEntry {
  const alive = state.exited !== true && state.childPid !== undefined && (pidAlive(state.childPid) || pidAlive(state.watcherPid));
  const session = !alive ? null : observe !== undefined ? observe(job, state) : job.host === "claude" ? observeClaude(job, state, env)
    : state.threadId === undefined ? "none" : observeCodex(job, state, new Set(), env);
  const fresh = now - state.started < NO_SESSION_MS;
  const muted = spawnMuted(job.id, env);
  const noRound = (state.rounds ?? 0) === 0 && state.notice !== "idle";
  // 「停在启动提示上」只在宿主进程确实还是当初起的那个时才说；进程刚没（可能是 Rex 重启）或 pid 换了人，就是不清楚。
  const prompt = session === "waiting" || (session === "none" && !fresh && noRound && pidAlive(state.childPid) && startedWith(state.childPid!, state.started));
  const current: SpawnedState = session === null ? "exited" : prompt ? "needs-user" : session === "none" ? fresh ? "starting" : "unknown"
    : session === "idle" ? state.turn ?? (fresh && noRound ? "starting" : "unknown") : "working";
  return {
    ...(current === "exited" && state.notice === "exited" && state.held && job.spawner !== null && !muted
      ? { unconfirmedSummary: state.held } : {}),
    id: job.id, address: spawnAddress(job, state), name: spawnName(job), host: job.host, dir: job.dir, state: current,
    last: session === null ? state.turn ?? null : null,
    why: session === "idle" || session === null ? oneLine(state.why ?? "", 300) : "", prompt,
    sinceMs: session === "idle" || session === null ? (state.turnAt === undefined ? null : now - state.turnAt) : null,
    started: state.started, rounds: state.rounds ?? 0, watching: alive && pidAlive(state.watcherPid ?? state.wrapperPid), muted, spawner: job.spawner,
  };
}

/** `ocs who`：包装进程还在、但宿主还没进入对话的 spawn（多半停在信任文件夹确认上）。 */
export function stalledSpawns(env: NodeJS.ProcessEnv = process.env, now = Date.now()): SpawnState[] {
  let files: string[];
  try { files = readdirSync(spawnDir(env)); } catch { return []; }
  const out: SpawnState[] = [];
  for (const file of files) {
    if (!file.endsWith(".state.json")) continue;
    const state = loadSpawnState(file.slice(0, 36), env);
    if (state === null || state.exited === true || !pidAlive(state.wrapperPid) || now - state.started < 20_000) continue;
    if (state.childPid === undefined) continue;
    const inConversation = state.host === "claude"
      ? resolveSessionSocketByPid(state.childPid, { expectSessionId: state.sessionId ?? null, env }).ok
      : state.threadId !== undefined;
    if (!inConversation) out.push(state);
  }
  return out;
}
