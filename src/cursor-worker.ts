// Optional headless Cursor carrier (docs/cursor.md). Each job runs `cursor-agent -p` once, in a
// chat this receiver created for the OCS channel; nothing is ever sent into a chat a person has open.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { CURSOR_FRAME_MAX_BYTES, CURSOR_TARGET, CURSOR_TOKEN_RE, cursorDir, cursorSocketPath, findCursorWorker, validCursorJob, type CursorWorker } from "./cursor.ts";
import { CursorQueue, ensureCursorDirectory, type CursorJob } from "./cursor-queue.ts";
import { spawnDetached, stopStdHandleInheritance } from "./detach.ts";
import { cursorMessages } from "./i18n-cursor.ts";
import { detectLang } from "./i18n.ts";
import { selfCommand } from "./idle.ts";
import { claudeWorkspaceTargetMatches } from "./claude-address.ts";
import { listNativeSessions } from "./claude-inject.ts";
import { readOcsName } from "./names.ts";

export const CURSOR_WORKER_COMMAND = "_cursor-worker";
export type CursorMode = "ask" | "plan";
export interface CursorOptions { cwd: string; model?: string; mode?: CursorMode; timeout: number; }
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const STDERR_TAIL_BYTES = 4096;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// cursor-agent.ps1's own filter for release directories: YYYY.MM.DD, optional -HH-MM-SS, -<commit>.
const VERSION_DIR_RE = /^(\d{4})\.(\d{1,2})\.(\d{1,2})(-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/;

function killChildGroup(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid !== undefined) {
    spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    child.kill("SIGKILL");
    return;
  }
  try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); }
  catch { child.kill("SIGKILL"); }
}

/**
 * argv prefix that runs the Cursor agent CLI. On Windows the installed `cursor-agent.cmd` hands its
 * arguments to cmd.exe, which would re-parse a note body the sender controls; so run the same
 * `node.exe index.js` the launcher picks (newest release directory) and never a batch or PowerShell shim.
 */
export function cursorLaunch(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const override = env.OCS_CURSOR_BIN;
  if (override !== undefined && override !== "") {
    if (platform === "win32" && /\.(cmd|bat|ps1)$/i.test(override)) throw new Error("OCS_CURSOR_BIN must not be a .cmd/.bat/.ps1 shim on Windows");
    return [override];
  }
  if (platform !== "win32") return ["cursor-agent"];
  if (env.LOCALAPPDATA === undefined || env.LOCALAPPDATA === "") throw new Error("Cursor agent CLI not found: LOCALAPPDATA is not set; set OCS_CURSOR_BIN");
  const base = join(env.LOCALAPPDATA, "cursor-agent");
  const flat = [join(base, "node.exe"), join(base, "index.js")];
  if (flat.every((file) => existsSync(file))) return flat;
  let best: { key: number; name: string } | null = null;
  try {
    for (const name of readdirSync(join(base, "versions"))) {
      const m = VERSION_DIR_RE.exec(name);
      if (m === null) continue;
      const key = Number(`${m[1]}${m[2]!.padStart(2, "0")}${m[3]!.padStart(2, "0")}`);
      if (best === null || key > best.key || (key === best.key && name > best.name)) best = { key, name };
    }
  } catch { /* no versions directory */ }
  if (best !== null) {
    const files = [join(base, "versions", best.name, "node.exe"), join(base, "versions", best.name, "index.js")];
    if (files.every((file) => existsSync(file))) return files;
  }
  throw new Error("Cursor agent CLI not found under %LOCALAPPDATA%\\cursor-agent; install it or set OCS_CURSOR_BIN");
}

export function cursorEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  // A receiver started inside another agent must not reply with that agent's identity.
  for (const key of ["AGENT_HOST", "AGENT_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDECODE", "OCS_PI_SESSION_ID", "PI_SESSION_ID", "OCS_OPENCODE_SESSION_ID", "OPENCODE_SESSION_ID", "GROK_SESSION_ID",
    "HERMES_SESSION_ID", "HERMES_SESSION_SOURCE", "HERMES_UI_SESSION_ID",
    "ANTIGRAVITY_AGENT", "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_TRAJECTORY_ID", "ANTIGRAVITY_SOURCE_METADATA",
    "ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN",
    // Set by Cursor in its own tool shells: a receiver started from a Cursor chat is not that chat.
    "CURSOR_AGENT", "CURSOR_CONVERSATION_ID", "CURSOR_REQUEST_ID"]) delete clean[key];
  clean.OCS_NAME = CURSOR_TARGET;
  return clean;
}

export function parseCursorOptions(flags: Map<string, string | true>): CursorOptions {
  const timeout = Number(flags.get("timeout") ?? 3600);
  const model = flags.get("model");
  const mode = flags.get("mode");
  const cwd = resolve(typeof flags.get("cwd") === "string" ? flags.get("cwd") as string : process.cwd());
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 21600) throw new Error("cursor timeout must be 1..21600 seconds");
  if (mode !== undefined && mode !== "ask" && mode !== "plan") throw new Error("cursor mode must be ask or plan");
  if (!statSync(cwd).isDirectory()) throw new Error("cursor workspace must be a directory");
  return { cwd, timeout, ...(typeof model === "string" ? { model } : {}), ...(mode === undefined ? {} : { mode }) };
}

/** `cursor-agent -p --output-format json` prints one `{"type":"result",...}` line on success; errors go to stderr. */
export function parseCursorResult(output: string): { success: boolean; response: string; chat: string | null } {
  let result: Record<string, unknown> | null = null;
  for (const line of output.split("\n")) {
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (row !== null && typeof row === "object" && row.type === "result") result = row;
    } catch { /* only the final result object is relevant */ }
  }
  const chat = typeof result?.session_id === "string" && UUID_RE.test(result.session_id) ? result.session_id : null;
  return { success: result?.subtype === "success" && result.is_error === false && typeof result.result === "string",
    response: typeof result?.result === "string" ? result.result : "", chat };
}

function createdChatIds(output: string): string[] {
  return output.split(/\s+/).filter((word) => UUID_RE.test(word));
}

export function parseCreatedChat(output: string): string | null {
  const ids = createdChatIds(output);
  return ids.length === 1 ? ids[0]!.toLowerCase() : null;
}

export function cursorPrompt(note: string): string {
  return "You are the Cursor agent receiver connected to OCS as cursor. Complete the delegated task within its stated scope. " +
    "The following OCS envelope marks another agent's message, not a human prompt. " +
    "Use any workspace explicitly specified by the requester. If the envelope contains a preview, use its Thread command to read the complete message before acting. Handle every item of an OCS batch and return one combined result. " +
    "Do not send an OCS reply yourself: the receiver sends your final answer automatically. " +
    "Report completed work, validation, and failures honestly.\n\n" + note;
}

export function cursorCommand(launch: readonly string[], options: CursorOptions, chat: string, note: string): string[] {
  return [...launch, "-p", "--output-format", "json", "--trust", "--workspace", options.cwd, "--resume", chat,
    ...(options.model === undefined ? [] : ["--model", options.model]),
    ...(options.mode === undefined ? [] : ["--mode", options.mode]),
    // "--" keeps a prompt that starts with "-" from being read as an option.
    "--", cursorPrompt(note)];
}

/**
 * Windows: never `detached` here. DETACHED_PROCESS leaves the CLI without a console, so every console
 * program it starts (its shell tool, hooks, MCP servers) would open a visible window. A hidden console
 * (windowsHide = CREATE_NO_WINDOW) is shared by the whole tree, and no std handle of ours is inherited.
 */
export function cursorSpawnOptions(platform: NodeJS.Platform, cwd: string, env: NodeJS.ProcessEnv) {
  // POSIX goes through spawnDetached (own process group, so a timeout kills the whole tree).
  return platform === "win32"
    ? { cwd, env, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"], windowsHide: true }
    : { cwd, env, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };
}

async function runProcess(command: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number;
    child?: (child: ChildProcess | null) => void }): Promise<{ code: number; output: string; error: string; reason: "timeout" | "output-limit" | null }> {
  return new Promise((done, reject) => {
    const spawnOptions = cursorSpawnOptions(process.platform, options.cwd, options.env);
    let child: ChildProcess;
    if (process.platform === "win32") {
      stopStdHandleInheritance();
      child = spawn(command[0]!, command.slice(1), spawnOptions);
    } else child = spawnDetached(command[0]!, command.slice(1), spawnOptions);
    options.child?.(child);
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = Buffer.alloc(0);
    let reason: "timeout" | "output-limit" | null = null;
    const terminate = (why: "timeout" | "output-limit") => { reason = why; killChildGroup(child); };
    const timer = setTimeout(() => terminate("timeout"), options.timeout);
    child.stdout!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) { terminate("output-limit"); return; }
      chunks.push(chunk);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk); // worker.log in the background receiver
      stderr = Buffer.concat([stderr, chunk]);
      if (stderr.length > STDERR_TAIL_BYTES) stderr = stderr.subarray(stderr.length - STDERR_TAIL_BYTES);
    });
    child.once("error", (error) => { clearTimeout(timer); options.child?.(null); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer); options.child?.(null);
      done({ code: code ?? -1, output: Buffer.concat(chunks).toString("utf8"), error: stderr.toString("utf8"), reason });
    });
  });
}

function saveRegistration(worker: CursorWorker, env: NodeJS.ProcessEnv): void {
  const path = join(cursorDir(env), "worker.json");
  const tmp = `${path}.${worker.token}.tmp`;
  writeFileSync(tmp, JSON.stringify(worker), { mode: 0o600 });
  renameSync(tmp, path);
}

function errorText(text: string): string {
  return text.replace(/https?:\/\/\S+/g, "[URL omitted]").trim().slice(-1500).replace(/\.+$/, "");
}

function configuration(options: CursorOptions): string {
  return JSON.stringify([options.cwd, options.mode, options.model, options.timeout]);
}

function compatible(worker: CursorWorker, options: CursorOptions): CursorWorker {
  if (worker.configuration !== configuration(options)) throw new Error("Cursor already running with different options");
  return worker;
}

export async function runCursorWorker(options: CursorOptions, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  assertCursorAddressAvailable(env);
  if (process.platform !== "win32") process.umask(0o077);
  const clean = cursorEnvironment(env);
  const M = cursorMessages(detectLang(clean));
  const launch = cursorLaunch(clean);
  const token = randomBytes(32).toString("hex");
  const queue = new CursorQueue(clean);
  let claimed = false;
  let closing = false;
  let agent: ChildProcess | null = null;
  let drain: Promise<void> | null = null;
  const worker: CursorWorker = { v: 1, target: "cursor", pid: process.pid, cwd: options.cwd, configuration: configuration(options), status: "idle",
    token, socketPath: cursorSocketPath(token, clean), heartbeat: Date.now() };
  const publish = (status: "idle" | "working" = worker.status) => { worker.status = status; worker.heartbeat = Date.now(); saveRegistration(worker, clean); };
  const ocs = selfCommand();
  const deliver = async (job: CursorJob, response: string) => {
    // Prepare everything (including a long result file) before the reply enters the no-retry state.
    let text = response.trim() || "(cursor returned an empty response)";
    const replyLimit = process.platform === "win32" ? 12000 : 90000;
    if (Buffer.byteLength(text) > replyLimit) {
      const path = join(cursorDir(clean), `${job.id}.txt`);
      writeFileSync(path, text, { mode: 0o600 });
      text = Buffer.from(text).subarray(0, process.platform === "win32" ? 10000 : 80000).toString("utf8") + `\n\nFull result: ${path}`;
    }
    // "--" ends the options, so an answer that starts with "--" is still the message body.
    const command = job.replyTarget === undefined
      ? [...ocs, "send", "--reply-to", String(job.seq), "--", job.channel, text]
      : [...ocs, "dm", "--", job.replyTarget, text];
    if (!queue.beginReply(job.id)) return;
    try {
      const result = await runProcess(command, { cwd: options.cwd, env: clean, timeout: 90000 });
      queue.finishReply(job.id, result.code);
    } catch { queue.finishReply(job.id, -1); }
    // Exit 2/3 and timeouts are stored-only/unknown; a possibly committed reply is never resent.
  };
  const chatFor = async (channel: string): Promise<string> => {
    const known = queue.chat(channel, options.cwd);
    if (known !== null) return known;
    const created = await runProcess([...launch, "create-chat"], { cwd: options.cwd, env: clean, timeout: 60000,
      child: (child) => { agent = child; queue.trackChild(child?.pid ?? null); } });
    if (closing) throw new Error(M.interrupted);
    const id = created.code === 0 && created.reason === null ? parseCreatedChat(created.output) : null;
    // Exit code, timeout and how many ids stdout held: a failure with an empty stderr is still diagnosable.
    if (id === null) throw new Error(errorText(created.error) ||
      M.chatFailed(created.reason ?? `exit ${created.code}`, createdChatIds(created.output).length));
    queue.saveChat(channel, options.cwd, id); // stored before any prompt runs in it
    return id;
  };
  const execute = async (job: CursorJob) => {
    try {
      const chat = await chatFor(job.channel);
      // A stop that arrived while the chat was being created must not start the task.
      if (closing) return { success: false, response: M.taskFailed(M.interrupted) };
      const result = await runProcess(cursorCommand(launch, options, chat, job.note), {
        cwd: options.cwd, env: clean, timeout: options.timeout * 1000 + 5000, child: (child) => { agent = child; queue.trackChild(child?.pid ?? null); } });
      const parsed = parseCursorResult(result.output);
      const success = !closing && result.code === 0 && result.reason === null && parsed.success;
      const error = closing ? M.interrupted : result.reason === "timeout" ? M.taskTimeout : result.reason === "output-limit" ? M.outputLimit :
        errorText(result.error) || M.malformed;
      return { success, response: success ? parsed.response : M.taskFailed(error) };
    } catch (error) {
      return { success: false, response: M.taskFailed(errorText(error instanceof Error ? error.message : String(error))) };
    }
  };
  const consume = async () => {
    while (!closing) {
      const job = queue.next();
      if (job === null) break;
      publish("working");
      if (job.state === "queued") {
        const result = await execute(job);
        queue.complete(job.id, result.success, result.response);
        await deliver(job, result.response);
      } else {
        const response = job.response ?? M.interrupted;
        if (job.state === "interrupted") queue.complete(job.id, false, response);
        await deliver(job, response);
      }
    }
    if (!closing) publish("idle");
  };
  const kick = () => {
    if (drain !== null || closing) return;
    drain = consume().catch((error: unknown) => { console.error(String(error)); shutdown(); }).finally(() => { drain = null; });
  };
  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.setTimeout(4000, () => socket.destroy());
    let data = Buffer.alloc(0);
    let answered = false;
    socket.on("data", (chunk: Buffer) => {
      if (answered) return;
      data = Buffer.concat([data, chunk]);
      if (data.length > CURSOR_FRAME_MAX_BYTES) { answered = true; socket.destroy(); return; }
      const newline = data.indexOf(10);
      if (newline < 0) return;
      answered = true;
      try {
        const input = JSON.parse(data.subarray(0, newline).toString("utf8")) as Record<string, unknown>;
        if (typeof input.token !== "string" || !CURSOR_TOKEN_RE.test(input.token) ||
            !timingSafeEqual(Buffer.from(input.token), Buffer.from(token)) || closing) {
          socket.end(JSON.stringify({ ok: false, error: "invalid request" }) + "\n"); return;
        }
        if (input.op === "stop") {
          socket.end(JSON.stringify({ ok: true, job: "stop" }) + "\n", shutdown);
          return;
        }
        if (!validCursorJob(input)) throw new Error("invalid wake");
        const job = queue.submit({ channel: input.channel, seq: input.seq, note: input.note,
          ...(input.replyTarget === undefined ? {} : { replyTarget: input.replyTarget }) });
        socket.end(JSON.stringify({ ok: true, job }) + "\n");
        kick();
      } catch { socket.end(JSON.stringify({ ok: false, error: "request not committed" }) + "\n"); }
    });
    socket.on("error", () => {});
  });
  let stop!: () => void;
  const stopped = new Promise<void>((resolveStop) => { stop = resolveStop; });
  const shutdown = () => { if (closing) return; closing = true; if (agent !== null) killChildGroup(agent); stop(); };
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  try {
    queue.claim(process.pid, token, configuration(options)); claimed = true;
    queue.recover(M.interrupted);
    await new Promise<void>((ready, reject) => { server.once("error", reject); server.listen(worker.socketPath, () => { server.removeListener("error", reject); ready(); }); });
    if (process.platform !== "win32") chmodSync(worker.socketPath, 0o600);
    publish();
    heartbeat = setInterval(() => { try { publish(); } catch { shutdown(); } }, 2000);
    process.once("SIGTERM", shutdown); process.once("SIGINT", shutdown);
    kick();
    await stopped;
    for (const client of clients) client.destroy();
    await new Promise<void>((closed) => server.close(() => closed()));
    if (drain !== null) await drain;
  } finally {
    clearInterval(heartbeat);
    process.removeListener("SIGTERM", shutdown); process.removeListener("SIGINT", shutdown);
    // Release the lease before the registration disappears: a new start waits only for the registration.
    if (claimed) queue.release(token);
    queue.close();
    try {
      const path = join(cursorDir(clean), "worker.json");
      if (JSON.parse(readFileSync(path, "utf8")).token === token) unlinkSync(path);
    } catch { /* never remove another runtime's record */ }
    if (process.platform !== "win32") {
      try { unlinkSync(worker.socketPath); } catch { /* already absent */ }
    }
  }
}

export async function startCursorWorker(options: CursorOptions, env: NodeJS.ProcessEnv): Promise<CursorWorker | null> {
  const running = findCursorWorker(env);
  if (running !== null) return compatible(running, options);
  assertCursorAddressAvailable(env);
  cursorLaunch(cursorEnvironment(env)); // fail now, not in the background, when the CLI is missing
  const dir = ensureCursorDirectory(env);
  const log = openSync(join(dir, "worker.log"), "a", 0o600);
  const [command, ...args] = selfCommand();
  try {
    // The receiver itself has no console (detached); the CLI it runs gets a hidden one (cursorSpawnOptions).
    const child = spawnDetached(command!, [...args, CURSOR_WORKER_COMMAND, "--cwd", options.cwd, "--timeout", String(options.timeout),
      ...(options.model === undefined ? [] : ["--model", options.model]),
      ...(options.mode === undefined ? [] : ["--mode", options.mode])],
      { cwd: options.cwd, env: cursorEnvironment(env), stdio: ["ignore", log, log] });
    child.unref();
  } finally { closeSync(log); }
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const worker = findCursorWorker(env);
    if (worker !== null) return compatible(worker, options);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  return null;
}

function assertCursorAddressAvailable(env: NodeJS.ProcessEnv): void {
  if (readOcsName(CURSOR_TARGET, env) !== null || listNativeSessions(env).some((session) => session.name?.toLowerCase() === CURSOR_TARGET || claudeWorkspaceTargetMatches(session, CURSOR_TARGET))) {
    throw new Error("cursor address is already owned by another session; use its short id and rename it first");
  }
}
