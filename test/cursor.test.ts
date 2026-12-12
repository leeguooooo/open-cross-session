import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { cursorSocketPath, findCursorWorker, openCursorPipe, wakeCursor, type CursorWorker } from "../src/cursor.ts";
import type { WindowsPipeApi, WindowsPipeServerFacts } from "../src/codex-ipc-win.ts";
import { collectingSink, deliverDm } from "../src/deliver.ts";
import { messages } from "../src/i18n.ts";
import { localAddressOf } from "../src/lan-daemon.ts";
import { isReservedOcsName } from "../src/names.ts";
import { resolveDmTarget, selfIdentity } from "../src/roster.ts";
import { tempDir, autoCleanupTempDirs } from "./tmp";

autoCleanupTempDirs();
const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });
const posixTest = process.platform === "win32" ? test.skip : test;
let tokenSeq = 0;
// Distinct token per test: on Windows the pipe name is global, not inside the temp directory.
const nextToken = () => (++tokenSeq).toString(16).padStart(2, "0").repeat(32);

test("Windows cursor pipe: same-handle pid and user are verified before any task or token is written", () => {
  const token = "a".repeat(64);
  const record: CursorWorker = { v: 1, target: "cursor", pid: 123, cwd: "/tmp", status: "idle", token,
    socketPath: cursorSocketPath(token, {}, "win32"), heartbeat: Date.now() };
  const facts: WindowsPipeServerFacts = { pipeOwnerSid: "S-1-5-21-1", serverUserSid: "S-1-5-21-1", serverPid: 123,
    serverImagePath: null, serverPackageFamily: null, serverPackageInstallPath: null };
  let closed = 0;
  let opened = 0;
  let written = 0;
  const handle = { facts: () => facts, available: () => 0, read: () => Buffer.alloc(0),
    write: () => { written++; return 0; }, close: () => { closed++; } };
  const api: WindowsPipeApi = { currentUserSid: () => "S-1-5-21-1", open: () => { opened++; return handle; }, pipeExists: () => true };
  expect(openCursorPipe(record, api)).toBe(handle);
  facts.serverPid = 124;
  expect(() => openCursorPipe(record, api)).toThrow("identity mismatch");
  facts.serverPid = 123; facts.serverUserSid = "S-1-5-21-2";
  expect(() => openCursorPipe(record, api)).toThrow("identity mismatch");
  facts.serverUserSid = "S-1-5-21-1"; facts.pipeOwnerSid = "S-1-5-21-2";
  expect(() => openCursorPipe(record, api)).toThrow("identity mismatch");
  facts.pipeOwnerSid = null;
  expect(() => openCursorPipe(record, api)).toThrow("identity mismatch");
  facts.pipeOwnerSid = "S-1-5-32-544";
  expect(openCursorPipe(record, api)).toBe(handle);
  expect(closed).toBe(4);
  expect(written).toBe(0);
  expect(opened).toBe(6);
  // A non-local or foreign pipe name is refused before it is even opened.
  expect(() => openCursorPipe({ ...record, socketPath: "\\\\remote\\pipe\\ocs-cursor-test" }, api)).toThrow("not a local");
  expect(() => openCursorPipe({ ...record, socketPath: cursorSocketPath("b".repeat(64), {}, "win32") }, api)).toThrow("not a local");
  expect(opened).toBe(6);
  expect(record.socketPath).not.toContain(token);
  expect(record.socketPath).toMatch(/^\\\\\.\\pipe\\ocs-cursor-[0-9a-f]{16}$/);
});

/** A real receiver double: a Unix socket, or on Windows a real named pipe served by this test process. */
async function worker(drop = false) {
  const home = tempDir("ocs-cu-");
  const dir = join(home, "cursor");
  mkdirSync(dir, { mode: 0o700 });
  const token = nextToken();
  const path = cursorSocketPath(token, { OCS_HOME: home });
  const requests: Record<string, unknown>[] = [];
  const server = createServer((socket) => {
    let frame = "";
    socket.setEncoding("utf8");
    socket.on("data", (data) => {
      frame += data;
      if (!frame.includes("\n")) return;
      requests.push(JSON.parse(frame));
      if (drop) socket.destroy();
      else socket.end(JSON.stringify({ ok: true, job: "job-1" }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  servers.push(server);
  if (process.platform !== "win32") chmodSync(path, 0o600);
  const record = { v: 1, target: "cursor", token, socketPath: path, pid: process.pid, cwd: home, status: "idle", heartbeat: Date.now() };
  const registration = join(dir, "worker.json");
  writeFileSync(registration, JSON.stringify(record), { mode: 0o600 });
  return { env: { OCS_HOME: home }, requests, registration, record, token };
}

test("discover and resolve the live cursor receiver with a compatible DM identity", async () => {
  const w = await worker();
  expect(findCursorWorker(w.env)?.target).toBe("cursor");
  const target = resolveDmTarget("cursor", w.env)!;
  expect(target.kind).toBe("cursor");
  expect(resolveDmTarget("Cursor", w.env)!.kind).toBe("cursor");
  expect(isReservedOcsName("cursor")).toBe(true);
  expect(isReservedOcsName("CURSOR")).toBe(true);
  expect(target.identity).toBe(selfIdentity("cursor"));
  expect(localAddressOf(target, "cursor", w.env)).toEqual({ key: "cursor", display: "cursor" });
});

test("stale, malformed or mismatched registrations are never contacted", async () => {
  const w = await worker();
  writeFileSync(w.registration, JSON.stringify({ ...w.record, heartbeat: Date.now() - 30000 }));
  expect(findCursorWorker(w.env)).toBeNull();
  writeFileSync(w.registration, JSON.stringify({ ...w.record, target: "agy" }));
  expect(findCursorWorker(w.env)).toBeNull();
  writeFileSync(w.registration, JSON.stringify({ ...w.record, socketPath: cursorSocketPath("c".repeat(64), w.env) }));
  expect(findCursorWorker(w.env)).toBeNull();
  writeFileSync(w.registration, JSON.stringify({ ...w.record, pid: 2 ** 30 }));
  expect(await wakeCursor({ channel: "test", seq: 1, note: "task" }, w.env)).toEqual({ ok: false, reason: "unavailable" });
  expect(w.requests).toHaveLength(0);
});

posixTest("a registration readable by other users is refused before writing", async () => {
  const w = await worker();
  chmodSync(w.registration, 0o644);
  expect(await wakeCursor({ channel: "test", seq: 1, note: "task" }, w.env)).toEqual({ ok: false, reason: "unavailable" });
  expect(w.requests).toHaveLength(0);
});

test("queue one wake with the original channel, sequence, Unicode and LAN reply target", async () => {
  const w = await worker();
  const input = { channel: "test", seq: 3, note: "任务：检查代码", replyTarget: "claude-12345678@peer" };
  expect(await wakeCursor(input, w.env)).toEqual({ ok: true, job: "job-1" });
  expect(w.requests).toEqual([{ ...input, token: w.token }]);
});

test("missing acknowledgement after writing is unknown and never automatically replayed", async () => {
  const w = await worker(true);
  const result = await wakeCursor({ channel: "test", seq: 1, note: "task" }, w.env);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toBe("unknown-outcome");
  expect(w.requests).toHaveLength(1);
});

test("an offline cursor receiver is not a live LAN address and a DM stays stored-only", async () => {
  const env = { OCS_HOME: tempDir("ocs-cursor-offline-") };
  expect(localAddressOf(resolveDmTarget("cursor", env)!, "cursor", env)).toBeNull();
  const sink = collectingSink();
  await deliverDm({ resolved: resolveDmTarget("cursor", env)!, target: "cursor", channel: "test", firstMessage: true,
    stableChannel: false, wakeInput: { channel: "test", seq: 1, from: "sender", body: "task" }, dmReplyTarget: null, env }, messages("en"), sink);
  expect(sink.outcome()).toBe("failed");
  expect(sink.lines.join("\n")).toContain("unavailable");
});

test("delivery acknowledges queuing and suppresses a self wake", async () => {
  const w = await worker();
  const input = { resolved: resolveDmTarget("cursor", w.env)!, target: "cursor", channel: "test", firstMessage: true,
    stableChannel: false, wakeInput: { channel: "test", seq: 1, from: "claude-test", body: "Review the code" },
    dmReplyTarget: null, env: w.env };
  const sink = collectingSink();
  await deliverDm(input, messages("en"), sink);
  expect(sink.outcome()).toBe("ok");
  expect(sink.lines[0]).toContain("durable task queue");
  expect(String(w.requests[0]?.note)).toContain("Review the code");
  await deliverDm({ ...input, env: { ...w.env, OCS_NAME: "cursor" } }, messages("en"), sink);
  await deliverDm({ ...input, wakeInput: { ...input.wakeInput, from: "cursor" } }, messages("en"), sink);
  expect(w.requests).toHaveLength(1);
});

test("reject a legacy name collision without waking either target", async () => {
  const w = await worker();
  const dir = join(w.env.OCS_HOME, "names");
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "cursor.json"), JSON.stringify({ v: 1, name: "cursor", kind: "codex", id: "11111111-1111-4111-8111-111111111111" }), { mode: 0o600 });
  const resolved = resolveDmTarget("cursor", w.env)!;
  expect(resolved.ambiguousNameTargets).toHaveLength(2);
  const sink = collectingSink();
  await deliverDm({ resolved, target: "cursor", channel: "test", firstMessage: true, stableChannel: false,
    wakeInput: { channel: "test", seq: 1, from: "sender", body: "private" }, dmReplyTarget: null, env: w.env }, messages("en"), sink);
  expect(sink.outcome()).toBe("failed");
  expect(w.requests).toHaveLength(0);
});

test("wire-size limits are checked after JSON escaping, before writing a request", async () => {
  const w = await worker();
  const result = await wakeCursor({ channel: "test", seq: 1, note: "\0".repeat(4096) }, w.env);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toBe("rejected");
  expect(await wakeCursor({ channel: "../x", seq: 1, note: "task" }, w.env)).toMatchObject({ ok: false, reason: "rejected" });
  expect(await wakeCursor({ channel: "test", seq: 0, note: "task" }, w.env)).toMatchObject({ ok: false, reason: "rejected" });
  expect(await wakeCursor({ channel: "test", seq: 1, note: "task", replyTarget: "no-at-sign" }, w.env)).toMatchObject({ ok: false, reason: "rejected" });
  expect(w.requests).toHaveLength(0);
});

test("a valid escaped wake fits in one protocol frame", async () => {
  const w = await worker();
  const note = "\u0001".repeat(4096);
  expect((await wakeCursor({ channel: "test", seq: 1, note }, w.env)).ok).toBe(true);
  expect(w.requests[0]?.note).toBe(note);
});
