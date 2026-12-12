// Optional Cursor agent CLI receiver (docs/cursor.md). Cursor exposes no channel into a live
// chat, so this is a dedicated headless receiver, modelled on the agy one (src/agy.ts).
// Same-user rendezvous files and a per-runtime token protect the carrier; on Windows the pipe
// server is verified on the very handle that carries the frame. channel/seq stay authoritative.
import { lstatSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { isAbsolute, join } from "node:path";
import { CHANNEL_RE, ocsHome } from "./store.ts";
import { nativeWindowsPipeApi, WindowsPipeStream, type WindowsPipeApi, type WindowsPipeHandle } from "./codex-ipc-win.ts";

export const CURSOR_TARGET = "cursor";
export const CURSOR_WAKE_TIMEOUT_MS = 4000;
export const CURSOR_TOKEN_RE = /^[0-9a-f]{64}$/;
export const CURSOR_NOTE_MAX_BYTES = 5120;
export const CURSOR_FRAME_MAX_BYTES = 6 * CURSOR_NOTE_MAX_BYTES + 2048;
const REPLY_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface CursorWorker {
  v: 1;
  target: "cursor";
  pid: number;
  cwd: string;
  configuration?: string;
  status: "idle" | "working";
  socketPath: string;
  token: string;
  heartbeat: number;
}

export function cursorDir(env: NodeJS.ProcessEnv = process.env): string { return join(ocsHome(env), "cursor"); }

export function cursorSocketPath(token: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (!CURSOR_TOKEN_RE.test(token)) throw new Error("invalid cursor runtime token");
  return platform === "win32" ? `\\\\.\\pipe\\ocs-cursor-${token.slice(0, 16)}` : join(cursorDir(env), `worker-${token.slice(0, 16)}.sock`);
}

export function findCursorWorker(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): CursorWorker | null {
  try {
    const dir = cursorDir(env);
    const path = join(dir, "worker.json");
    for (const [file, directory] of [[dir, true], [path, false]] as const) {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || (platform !== "win32" && (stat.mode & 0o077) !== 0) ||
          (typeof process.getuid === "function" && stat.uid !== process.getuid())) return null;
      if (directory ? !stat.isDirectory() : !stat.isFile() || stat.size > 4096) return null;
    }
    const r = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (r.v !== 1 || r.target !== CURSOR_TARGET || typeof r.pid !== "number" || !Number.isInteger(r.pid) || r.pid <= 0 ||
        typeof r.cwd !== "string" || !isAbsolute(r.cwd) || (r.status !== "idle" && r.status !== "working") ||
        typeof r.token !== "string" || !CURSOR_TOKEN_RE.test(r.token) || typeof r.socketPath !== "string" ||
        r.socketPath !== cursorSocketPath(r.token, env, platform) ||
        typeof r.heartbeat !== "number" || Math.abs(Date.now() - r.heartbeat) > 15000) return null;
    process.kill(r.pid, 0);
    if (platform !== "win32") {
      const stat = lstatSync(r.socketPath);
      if (!stat.isSocket() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
          (typeof process.getuid === "function" && stat.uid !== process.getuid())) return null;
    }
    return r as unknown as CursorWorker;
  } catch { return null; }
}

export interface CursorJobInput { channel: string; seq: number; note: string; replyTarget?: string; }
export type CursorWakeResult =
  | { ok: true; job: string }
  | { ok: false; reason: "unavailable" | "rejected" | "unknown-outcome"; detail?: string };

export function validCursorJob(input: unknown): input is CursorJobInput {
  if (typeof input !== "object" || input === null) return false;
  const r = input as Record<string, unknown>;
  return typeof r.channel === "string" && CHANNEL_RE.test(r.channel) &&
    typeof r.seq === "number" && Number.isSafeInteger(r.seq) && r.seq > 0 &&
    typeof r.note === "string" && !r.note.includes("\0") && Buffer.byteLength(r.note, "utf8") <= CURSOR_NOTE_MAX_BYTES &&
    (r.replyTarget === undefined || (typeof r.replyTarget === "string" && REPLY_TARGET_RE.test(r.replyTarget)));
}

export async function wakeCursor(input: CursorJobInput, env: NodeJS.ProcessEnv = process.env,
  api?: WindowsPipeApi): Promise<CursorWakeResult> {
  if (!validCursorJob(input)) return { ok: false, reason: "rejected", detail: "invalid wake" };
  return requestCursor(input, env, api);
}

/** Stop is an authenticated request on every platform; SIGTERM on Windows would be a hard kill. */
export async function stopCursorWorker(env: NodeJS.ProcessEnv = process.env): Promise<CursorWakeResult> {
  return requestCursor({ op: "stop" }, env);
}

/** Opens the receiver pipe and proves, on this same handle, that its server is the registered pid of this user. */
export function openCursorPipe(worker: CursorWorker, api: WindowsPipeApi = nativeWindowsPipeApi()): WindowsPipeHandle {
  if (worker.socketPath !== cursorSocketPath(worker.token, {}, "win32")) throw new Error("not a local cursor pipe");
  const handle = api.open(worker.socketPath);
  if (handle === null) throw new Error("cursor pipe unavailable");
  try {
    const self = api.currentUserSid();
    const facts = handle.facts();
    // Elevated processes may create objects owned by Administrators; pid and user are still required.
    if (self === null || facts.serverUserSid?.toUpperCase() !== self.toUpperCase() ||
        facts.serverPid !== worker.pid || (facts.pipeOwnerSid?.toUpperCase() !== self.toUpperCase() &&
        facts.pipeOwnerSid !== "S-1-5-32-544")) throw new Error("cursor pipe server identity mismatch");
    return handle;
  } catch (error) { handle.close(); throw error; }
}

async function requestCursor(input: CursorJobInput | { op: "stop" }, env: NodeJS.ProcessEnv,
  api?: WindowsPipeApi, platform: NodeJS.Platform = process.platform): Promise<CursorWakeResult> {
  const worker = findCursorWorker(env, platform);
  if (worker === null) return { ok: false, reason: "unavailable" };
  const frame = JSON.stringify({ ...input, token: worker.token }) + "\n";
  if (Buffer.byteLength(frame) > CURSOR_FRAME_MAX_BYTES) return { ok: false, reason: "rejected", detail: "encoded wake too large" };
  return new Promise((resolve) => {
    let written = false;
    let done = false;
    let data = "";
    let socket: { destroy(): void; write(data: string | Buffer): unknown } | null = null;
    const finish = (result: CursorWakeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(result);
    };
    // Once any byte may have left, the outcome is unknown and the wake is never repeated.
    const fail = (detail: string) => finish({ ok: false, reason: written ? "unknown-outcome" : "unavailable", detail });
    const timer = setTimeout(() => fail("worker acknowledgement timed out"), CURSOR_WAKE_TIMEOUT_MS);
    const send = () => {
      written = true;
      try { socket!.write(Buffer.from(frame)); } catch (error) { fail(String(error)); }
    };
    const receive = (chunk: string) => {
      data += chunk;
      if (Buffer.byteLength(data) > CURSOR_FRAME_MAX_BYTES) { fail("oversized worker reply"); return; }
      if (!data.includes("\n")) return;
      try {
        const reply = JSON.parse(data.slice(0, data.indexOf("\n"))) as Record<string, unknown>;
        if (reply.ok === true && typeof reply.job === "string") finish({ ok: true, job: reply.job });
        else if (reply.ok === false) finish({ ok: false, reason: "rejected", detail: String(reply.error ?? "rejected") });
        else fail("malformed worker reply");
      } catch { fail("malformed worker reply"); }
    };
    if (platform === "win32") {
      try {
        const handle = openCursorPipe(worker, api);
        socket = new WindowsPipeStream(handle, (chunk) => receive(chunk.toString("utf8")), (error) => fail(error.message));
        send();
      } catch (error) { fail(String(error)); }
    } else {
      const unix = connect(worker.socketPath);
      socket = unix;
      unix.setEncoding("utf8");
      unix.on("connect", send);
      unix.on("data", receive);
      unix.on("error", (error) => fail(error.message));
      unix.on("close", () => { if (!done) fail("worker closed without acknowledgement"); });
    }
  });
}
