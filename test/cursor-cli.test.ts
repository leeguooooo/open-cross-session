// End to end through the real ocs CLI and a real receiver process, with a cursor-agent double
// (test/fixtures/cursor-cli.ts). Runs on Windows too: there the double is compiled to an .exe,
// because the receiver refuses .cmd/.ps1 shims.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findCursorWorker, wakeCursor } from "../src/cursor.ts";
import { CURSOR_WORKER_COMMAND } from "../src/cursor-worker.ts";
import { readMessages } from "../src/store.ts";
import { tempDir, autoCleanupTempDirs } from "./tmp";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const FAKE = join(import.meta.dir, "fixtures", "cursor-cli.ts");
const CHAT = "22222222-2222-4222-8222-222222222222";
const children: ReturnType<typeof Bun.spawn>[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) { child.kill("SIGTERM"); await child.exited; }
});
autoCleanupTempDirs();
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
let windowsFake = process.env.OCS_TEST_CURSOR_BINARY ?? "";
let fakeDir: string | null = null; // outlives each test's temp directories
afterAll(() => { if (fakeDir !== null) rmSync(fakeDir, { recursive: true, force: true }); });

beforeAll(async () => {
  if (process.platform !== "win32" || windowsFake !== "") return;
  fakeDir = mkdtempSync(join(tmpdir(), "ocs-cursor-fake-"));
  const out = join(fakeDir, "fake-cursor.exe");
  const build = Bun.spawn([process.execPath, "build", "--compile", FAKE, "--outfile", out], { stdout: "ignore", stderr: "pipe" });
  if (await build.exited !== 0) throw new Error(await new Response(build.stderr).text());
  windowsFake = out;
}, 120000);

async function until<T>(read: () => T | null | false): Promise<T> {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== null && value !== false) return value;
    await new Promise((wait) => setTimeout(wait, 25));
  }
  throw new Error("cursor test condition not met");
}

async function fixture(extra: NodeJS.ProcessEnv = {}) {
  const home = tempDir("ocs-cc-");
  const events = join(home, "events.jsonl");
  let binary = windowsFake;
  if (process.platform !== "win32") {
    binary = join(home, "fake-cursor-agent");
    writeFileSync(binary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(FAKE)} "$@"\n`, { mode: 0o700 });
  }
  const env: NodeJS.ProcessEnv = { ...process.env, OCS_HOME: home, OCS_LANG: "en", OCS_NO_UPDATE_CHECK: "1",
    OCS_CURSOR_BIN: binary, OCS_CURSOR_TEST_LOG: events,
    // As if the receiver were started from inside a Cursor chat: it must not inherit that identity.
    CURSOR_AGENT: "1", CURSOR_CONVERSATION_ID: "99999999-9999-4999-8999-999999999999", ...extra };
  const child = Bun.spawn([process.execPath, CLI, CURSOR_WORKER_COMMAND, "--cwd", home], { env, stdout: "ignore", stderr: "pipe" });
  children.push(child);
  try { await until(() => findCursorWorker(env)); }
  catch (error) {
    child.kill("SIGTERM"); await child.exited;
    throw new Error(`${String(error)}: ${await new Response(child.stderr).text()}`);
  }
  const run = async (args: string[]) => {
    const cli = Bun.spawn([process.execPath, CLI, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [output, error, code] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited]);
    return { output, error, code };
  };
  const messages = (channel: string) => readMessages(channel, { env });
  const turns = () => existsSync(events)
    ? readFileSync(events, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown> & { args: string[] })
    : [];
  return { home, env, events, run, messages, turns };
}

test("real CLI: DM, automatic reply, duplicate suppression and per-channel chat resume", async () => {
  const f = await fixture();
  const status = await f.run(["cursor", "status", "--json"]);
  expect(status.output).not.toContain("token");
  expect(JSON.parse(status.output).target).toBe("cursor");
  const sent = await f.run(["dm", "cursor", "检查这段代码", "--as", "tester", "--json"]);
  expect(sent.code).toBe(0);
  const { channel } = JSON.parse(sent.output);
  await until(() => f.messages(channel).find((message) => message.from === "cursor") ?? null);
  expect(f.messages(channel)[1]?.reply_to).toBe(1);
  expect(f.messages(channel)[1]?.body).toBe("FAKE_CURSOR_OK");
  await wakeCursor({ channel, seq: 1, note: "repeat wake" }, f.env);
  expect((await f.run(["dm", "cursor", "Continue the review", "--as", "tester"])).code).toBe(0);
  await until(() => f.messages(channel).filter((message) => message.from === "cursor").length === 2 || false);
  const turns = f.turns();
  // One create-chat for the channel, then two prompt runs that both resume that same chat.
  expect(turns.map((turn) => turn.args[0])).toEqual(["create-chat", "-p", "-p"]);
  for (const turn of turns.slice(1)) {
    expect(turn.args[turn.args.indexOf("--resume") + 1]).toBe(CHAT);
    expect(turn.args.at(-1)).toContain("OCS");
    expect(turn.args.at(-2)).toBe("--");
  }
  expect(turns[1]!.args.at(-1)).toContain("检查这段代码");
  expect(turns[1]!.identity).toBe("cursor");
  expect(turns[1]!.codex).toBeNull();
  expect(turns[1]!.cursorConversation).toBeNull();
  if (process.platform === "win32") {
    // Windows: the CLI runs in a console that has no window, so its children open none either.
    for (const turn of turns) expect(turn.consoleState).toEqual({ console: true, window: false });
  }
  const who = JSON.parse((await f.run(["who", "--json"])).output);
  const entry = who.entries.find((e: { kind: string }) => e.kind === "cursor");
  expect(entry.target).toBe("cursor");
  expect(entry.capabilities.busyDelivery).toBe("serial");
  expect((await f.run(["who"])).output).toContain("Cursor agent receiver");
}, 60000);

test("real CLI: @cursor mentions queue behind an active turn and run serially", async () => {
  const f = await fixture({ OCS_CURSOR_TEST_DELAY: "700" });
  expect((await f.run(["send", "team", "Task one @cursor", "--as", "tester"])).code).toBe(0);
  await until(() => findCursorWorker(f.env)?.status === "working" || false);
  expect((await f.run(["send", "team", "Task two @Cursor", "--as", "tester"])).code).toBe(0);
  await until(() => f.messages("team").filter((message) => message.from === "cursor").length === 2 || false);
  expect(f.turns().filter((turn) => turn.args[0] === "-p")).toHaveLength(2);
}, 60000);

test("real CLI: a failed turn is reported once, with URLs removed, and never retried", async () => {
  const f = await fixture({ OCS_CURSOR_TEST_FAIL: "1" });
  const { channel } = JSON.parse((await f.run(["dm", "cursor", "Do it", "--as", "tester", "--json"])).output);
  const reply = await until(() => f.messages(channel).find((message) => message.from === "cursor") ?? null);
  expect(reply.body).toContain("cursor task failed");
  expect(reply.body).toContain("model refused");
  expect(reply.body).toContain("[URL omitted]");
  expect(reply.body).not.toContain("example.invalid");
  await Bun.sleep(300);
  expect(f.turns().filter((turn) => turn.args[0] === "-p")).toHaveLength(1);
}, 60000);

test("real CLI: when no chat can be created, no prompt runs and the failure is reported", async () => {
  const f = await fixture({ OCS_CURSOR_TEST_CREATE_FAIL: "1" });
  const { channel } = JSON.parse((await f.run(["dm", "cursor", "Do it", "--as", "tester", "--json"])).output);
  const reply = await until(() => f.messages(channel).find((message) => message.from === "cursor") ?? null);
  expect(reply.body).toContain("Authentication required");
  expect(f.turns().map((turn) => turn.args[0])).toEqual(["create-chat"]);
}, 60000);

test("real CLI: create-chat without an id or stderr reports its exit status and id count", async () => {
  const f = await fixture({ OCS_CURSOR_TEST_CREATE_EMPTY: "1" });
  const { channel } = JSON.parse((await f.run(["dm", "cursor", "Do it", "--as", "tester", "--json"])).output);
  const reply = await until(() => f.messages(channel).find((message) => message.from === "cursor") ?? null);
  expect(reply.body).toContain("did not return a chat id (exit 0, 0 chat ids on stdout)");
  expect(f.turns().map((turn) => turn.args[0])).toEqual(["create-chat"]);
}, 60000);

test("real CLI: a stop during chat creation never starts the task", async () => {
  const f = await fixture({ OCS_CURSOR_TEST_CREATE_DELAY: "1500" });
  expect((await f.run(["dm", "cursor", "Do it", "--as", "tester"])).code).toBe(0);
  await until(() => f.turns().length === 1 || false);
  expect((await f.run(["cursor", "stop"])).code).toBe(0);
  await Bun.sleep(2500);
  expect(f.turns().map((turn) => turn.args[0])).toEqual(["create-chat"]);
}, 60000);

test("real CLI: an answer that starts with -- is delivered as the message body", async () => {
  const f = await fixture({ OCS_CURSOR_TEST_RESULT: "--reply-to 99 looks like a flag" });
  const { channel } = JSON.parse((await f.run(["dm", "cursor", "Do it", "--as", "tester", "--json"])).output);
  const reply = await until(() => f.messages(channel).find((message) => message.from === "cursor") ?? null);
  expect(reply.body).toBe("--reply-to 99 looks like a flag");
  expect(reply.reply_to).toBe(1);
}, 60000);

test("real CLI: start/status/stop leaves no receiver and rejects invalid options", async () => {
  const f = await fixture();
  expect((await f.run(["cursor", "start", "--cwd", f.home])).code).toBe(0);
  expect((await f.run(["cursor", "start", "--timeout", "0"])).code).toBe(1);
  expect((await f.run(["cursor", "start", "--mode", "yolo"])).code).toBe(1);
  expect((await f.run(["cursor", "status", "--cwd", f.home])).code).toBe(1);
  expect((await f.run(["cursor", "stop"])).code).toBe(0);
  expect(findCursorWorker(f.env)).toBeNull();
  expect(JSON.parse((await f.run(["cursor", "status", "--json"])).output)).toBeNull();
  const offline = await f.run(["dm", "cursor", "Anyone?", "--as", "tester"]);
  expect(offline.output + offline.error).toContain("unavailable");
}, 60000);
