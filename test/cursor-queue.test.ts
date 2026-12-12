import { afterEach, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CursorQueue } from "../src/cursor-queue.ts";
import { appendMessage } from "../src/store.ts";
import { cursorCommand, cursorEnvironment, cursorLaunch, cursorSpawnOptions, parseCreatedChat, parseCursorOptions, parseCursorResult } from "../src/cursor-worker.ts";
import { cursorMessages } from "../src/i18n-cursor.ts";
import { tempDir, autoCleanupTempDirs } from "./tmp";

const queues: CursorQueue[] = [];
// Close SQLite before the temp directories are removed (Windows cannot delete an open database).
afterEach(() => { for (const queue of queues.splice(0)) queue.close(); });
autoCleanupTempDirs();
const posixTest = process.platform === "win32" ? test.skip : test;
const CHAT = "22222222-2222-4222-8222-222222222222";

function setup() {
  const env = { OCS_HOME: tempDir("ocs-cursor-q-") };
  const queue = new CursorQueue(env);
  queues.push(queue);
  return { env, queue };
}

test("only committed messages are accepted; duplicate wakes never repeat a task", () => {
  const { env, queue } = setup();
  expect(() => queue.submit({ channel: "team", seq: 1, note: "fabricated" })).toThrow("message missing");
  appendMessage({ channel: "team", from: "tester", body: "real task", env });
  const id = queue.submit({ channel: "team", seq: 1, note: "real task" });
  expect(queue.submit({ channel: "team", seq: 1, note: "real task" })).toBe(id);
  expect(queue.next()?.id).toBe(id);
  expect(queue.next()).toBeNull();
  appendMessage({ channel: "team", from: "cursor", body: "my own reply", env });
  expect(() => queue.submit({ channel: "team", seq: 2, note: "self" })).toThrow("self wake");
});

test("a job is marked running before the CLI starts, and crash recovery never runs it again", () => {
  const { env, queue } = setup();
  appendMessage({ channel: "team", from: "tester", body: "task", env });
  queue.submit({ channel: "team", seq: 1, note: "task" });
  expect(queue.next()?.state).toBe("queued");
  queue.recover("interrupted");
  const recovered = queue.next();
  expect(recovered?.state).toBe("interrupted");
  expect(recovered?.response).toBe("interrupted");
  queue.complete(recovered!.id, false, "interrupted");
  expect(queue.beginReply(recovered!.id)).toBe(true);
  queue.finishReply(recovered!.id, 0);
  expect(queue.next()).toBeNull();
});

test("jobs committed in the same millisecond run in arrival order", () => {
  const { env, queue } = setup();
  const now = Date.now;
  Date.now = () => 1_000;
  try {
    for (const body of ["first", "second", "third"]) {
      const seq = appendMessage({ channel: "team", from: "tester", body, env }).seq;
      queue.submit({ channel: "team", seq, note: body });
    }
  } finally { Date.now = now; }
  const order: string[] = [];
  for (let job = queue.next(); job !== null; job = queue.next()) { order.push(job.note); queue.complete(job.id, true, "ok"); queue.beginReply(job.id); }
  expect(order).toEqual(["first", "second", "third"]);
});

test("a reply interrupted while sending is never resent", () => {
  const { env, queue } = setup();
  appendMessage({ channel: "team", from: "tester", body: "task", env });
  const id = queue.submit({ channel: "team", seq: 1, note: "task" });
  queue.next();
  queue.complete(id, true, "done");
  expect(queue.beginReply(id)).toBe(true);
  queue.recover("interrupted");
  expect(queue.next()).toBeNull();
  expect(queue.beginReply(id)).toBe(false);
});

test("per-channel chat ids and queued tasks survive reopening; one receiver per queue", () => {
  const { env, queue } = setup();
  appendMessage({ channel: "team", from: "tester", body: "task", env });
  queue.submit({ channel: "team", seq: 1, note: "task" });
  queue.saveChat("team", "/ws", CHAT);
  queue.claim(process.pid, "a");
  queue.close(); queues.pop();
  const reopened = new CursorQueue(env);
  queues.push(reopened);
  expect(reopened.chat("team", "/ws")).toBe(CHAT);
  expect(reopened.chat("team", "/other-ws")).toBeNull();
  expect(reopened.chat("other", "/ws")).toBeNull();
  expect(reopened.next()?.note).toBe("task");
  expect(() => reopened.claim(process.pid + 1, "b")).toThrow("already running");
  reopened.release("a");
  reopened.claim(process.pid, "b");
});

posixTest("private state directory and database refuse symlinks", () => {
  const home = tempDir("ocs-cursor-link-");
  const target = tempDir("ocs-cursor-target-");
  symlinkSync(target, join(home, "cursor"));
  expect(() => new CursorQueue({ OCS_HOME: home })).toThrow("private");
  const other = tempDir("ocs-cursor-db-");
  mkdirSync(join(other, "cursor"), { mode: 0o700 });
  writeFileSync(join(other, "target"), "");
  symlinkSync(join(other, "target"), join(other, "cursor", "jobs.sqlite3"));
  expect(() => new CursorQueue({ OCS_HOME: other })).toThrow("unsafe");
});

test("the result parser accepts only a successful result line from cursor-agent", () => {
  const ok = parseCursorResult(`progress\n{"type":"result","subtype":"success","is_error":false,"result":"完成","session_id":"${CHAT}","request_id":"r"}\n`);
  expect(ok).toEqual({ success: true, response: "完成", chat: CHAT });
  expect(parseCursorResult('{"type":"result","subtype":"success","is_error":true,"result":"x"}').success).toBe(false);
  expect(parseCursorResult('{"type":"result","subtype":"error","is_error":false,"result":"x"}').success).toBe(false);
  expect(parseCursorResult('{"type":"assistant","result":"x"}').success).toBe(false);
  expect(parseCursorResult('{"type":"result","subtype":"success","is_error":false,"result":"x","session_id":"--flag"}').chat).toBeNull();
  expect(parseCursorResult("not JSON").success).toBe(false);
  expect(parseCreatedChat(`${CHAT}\n`)).toBe(CHAT);
  expect(parseCreatedChat("Error: Authentication required.")).toBeNull();
  expect(parseCreatedChat(`${CHAT} ${CHAT.replace(/2/g, "3")}`)).toBeNull();
});

test("the CLI is run with the note after --, in the receiver's own chat, with no permission flags by default", () => {
  const options = parseCursorOptions(new Map([["cwd", tempDir("ocs-cursor-ws-")]]));
  expect(options.mode).toBeUndefined();
  const args = cursorCommand(["cursor-agent"], options, CHAT, "-rf & calc");
  expect(args.slice(0, 9)).toEqual(["cursor-agent", "-p", "--output-format", "json", "--trust", "--workspace", options.cwd, "--resume", CHAT]);
  expect(args.at(-2)).toBe("--");
  expect(args.at(-1)).toEndWith("-rf & calc");
  for (const flag of ["--force", "--yolo", "--approve-mcps", "--sandbox", "--mode"]) expect(args).not.toContain(flag);
  const strict = parseCursorOptions(new Map([["cwd", options.cwd], ["mode", "ask"], ["model", "auto"]]));
  expect(cursorCommand(["c"], strict, CHAT, "n")).toEqual(expect.arrayContaining(["--mode", "ask", "--model", "auto"]));
  expect(() => parseCursorOptions(new Map([["mode", "yolo"]]))).toThrow("ask or plan");
  expect(() => parseCursorOptions(new Map([["timeout", "0"]]))).toThrow("timeout");
});

test("Windows: the CLI is never detached and never reached through a cmd/PowerShell shim", () => {
  const win = cursorSpawnOptions("win32", "C:\\w", {});
  expect("detached" in win).toBe(false);
  expect(win.windowsHide).toBe(true);
  expect(win.stdio).toEqual(["ignore", "pipe", "pipe"]);
  for (const shim of ["C:\\a\\cursor-agent.cmd", "C:\\a\\agent.PS1", "C:\\a\\x.bat"]) {
    expect(() => cursorLaunch({ OCS_CURSOR_BIN: shim }, "win32")).toThrow("shim");
  }
  const base = tempDir("ocs-cursor-install-");
  const install = join(base, "cursor-agent");
  for (const version of ["2026.9.28-64d2043", "2026.11.17-f532c45", "2026.11.5-86047df", "not-a-version"]) {
    mkdirSync(join(install, "versions", version), { recursive: true });
    writeFileSync(join(install, "versions", version, "node.exe"), "");
    writeFileSync(join(install, "versions", version, "index.js"), "");
  }
  expect(cursorLaunch({ LOCALAPPDATA: base }, "win32")).toEqual([
    join(install, "versions", "2026.11.17-f532c45", "node.exe"), join(install, "versions", "2026.11.17-f532c45", "index.js")]);
  expect(() => cursorLaunch({ LOCALAPPDATA: tempDir("ocs-cursor-none-") }, "win32")).toThrow("not found");
  expect(() => cursorLaunch({}, "win32")).toThrow("LOCALAPPDATA");
  expect(cursorLaunch({}, "linux")).toEqual(["cursor-agent"]);
});

test("receiver commands have their own identity without changing auth or permission settings", () => {
  const env = cursorEnvironment({ CODEX_THREAD_ID: "other", CLAUDECODE: "1", OCS_NAME: "other", CURSOR_AGENT: "1",
    CURSOR_CONVERSATION_ID: CHAT, CURSOR_REQUEST_ID: "r", CURSOR_API_KEY: "existing", SSH_CONNECTION: "ssh", SHELL: "/bin/zsh" });
  for (const key of ["CODEX_THREAD_ID", "CLAUDECODE", "CURSOR_AGENT", "CURSOR_CONVERSATION_ID", "CURSOR_REQUEST_ID"]) expect(env[key]).toBeUndefined();
  expect(env.OCS_NAME).toBe("cursor");
  expect(env.CURSOR_API_KEY).toBe("existing");
  expect(env.SSH_CONNECTION).toBe("ssh");
  expect(env.SHELL).toBe("/bin/zsh");
  expect(Object.keys(cursorMessages("en"))).toEqual(Object.keys(cursorMessages("zh")));
});

test("recovery fences live children and never changes a queued task's workspace", () => {
  const { env, queue } = setup();
  queue.claim(process.pid, "a", "workspace A");
  appendMessage({ channel: "team", from: "tester", body: "task", env });
  queue.submit({ channel: "team", seq: 1, note: "task" });
  queue.trackChild(process.pid);
  queue.release("a");
  expect(() => queue.claim(process.pid, "b", "workspace A")).toThrow("still running");
  queue.trackChild(null);
  expect(() => queue.claim(process.pid, "b", "workspace B")).toThrow("previous workspace");
  queue.claim(process.pid, "b", "workspace A");
  expect(queue.next()?.note).toBe("task");
});
