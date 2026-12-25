import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { barReport } from "../src/bar.ts";
import { CLAUDE_NATIVE_SESSIONS_DIR_ENV } from "../src/claude-inject.ts";
import { CLAUDE_PROJECTS_DIR_ENV } from "../src/seen-wakes.ts";
import { appendMessage, channelLogPath, loadCursor, saveCursor } from "../src/store.ts";
import { autoCleanupTempDirs, tempDir } from "./tmp";

autoCleanupTempDirs();

const ANN = "aaaaaaaa-1111-4222-8333-444444444444";
const BEN = "bbbbbbbb-1111-4222-8333-444444444444";

/** Two live Claude sessions, each with its own (empty) transcript. */
function fixture() {
  const root = tempDir("ocs-bar-");
  const dirs = { sessions: join(root, "sessions"), projects: join(root, "projects") };
  mkdirSync(dirs.sessions, { mode: 0o700 });
  mkdirSync(join(dirs.projects, "-work"), { recursive: true });
  const env: NodeJS.ProcessEnv = {
    OCS_HOME: join(root, "home"),
    [CLAUDE_NATIVE_SESSIONS_DIR_ENV]: dirs.sessions,
    [CLAUDE_PROJECTS_DIR_ENV]: dirs.projects,
  };
  const transcript = (sessionId: string) => join(dirs.projects, "-work", `${sessionId}.jsonl`);
  for (const [pid, sessionId, name] of [[process.pid, ANN, "ann"], [process.ppid, BEN, "ben"]] as const) {
    writeFileSync(join(dirs.sessions, `${pid}.json`), JSON.stringify({
      pid, sessionId, name, cwd: join(root, name), status: "idle", messagingSocketPath: join(root, `${name}.sock`),
    }), { mode: 0o600 });
    writeFileSync(transcript(sessionId), "");
  }
  const unread = () => Object.fromEntries(barReport(env).sessions.map((s) => [s.session_id, s.unread]));
  return { env, transcript, unread };
}

test("a wake one session has read counts only for that session, and stays read", () => {
  const { env, transcript, unread } = fixture();
  appendMessage({ channel: "team", from: "zoe", body: "old", env });
  appendMessage({ channel: "team", from: "zoe", body: "@ann @ben please look", env });
  saveCursor("team", "ann", 1, env);
  saveCursor("team", "ben", 1, env);
  expect(unread()).toEqual({ [ANN]: 1, [BEN]: 1 });

  writeFileSync(transcript(ANN), JSON.stringify({
    type: "user",
    message: { role: "user", content: "[ocs wake] zoe mentioned you in #team (seq 2)\n\n@ann @ben please look" },
  }) + "\n");
  expect(unread()).toEqual({ [ANN]: 0, [BEN]: 1 });
  expect([loadCursor("team", "ann", env), loadCursor("team", "ben", env)]).toEqual([2, 1]);
  // The evidence scrolls out of the record: the saved cursor remembers it.
  writeFileSync(transcript(ANN), "");
  expect(unread()).toEqual({ [ANN]: 0, [BEN]: 1 });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable or damaged channel does not fail the answer", () => {
  const { env, unread } = fixture();
  appendMessage({ channel: "good", from: "zoe", body: "@ann hi", env });
  appendMessage({ channel: "locked", from: "zoe", body: "@ann @ben hi", env });
  chmodSync(channelLogPath("locked", env), 0);
  writeFileSync(channelLogPath("garbage", env), "{not json\n\0\0@ben\n", { mode: 0o600 });
  expect(unread()).toEqual({ [ANN]: 1, [BEN]: 0 });
});
