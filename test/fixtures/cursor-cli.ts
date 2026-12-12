// A headless cursor-agent double: no authentication or network use. Output shapes copied from
// cursor-agent 2026.11.17 (`create-chat` prints the id; `-p --output-format json` prints one result line).
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const CHAT = "22222222-2222-4222-8222-222222222222";

/** Windows only: does this process have a console, and is that console's window hidden? */
function consoleState(): { console: boolean; window: boolean } | null {
  if (process.platform !== "win32") return null;
  try {
    const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
    const k = dlopen("kernel32.dll", { GetConsoleWindow: { args: [], returns: "u64" }, GetConsoleCP: { args: [], returns: "u32" } });
    return { console: Number(k.symbols.GetConsoleCP()) !== 0, window: BigInt(k.symbols.GetConsoleWindow() as number | bigint) !== 0n };
  } catch { return null; }
}

if (process.env.OCS_CURSOR_TEST_LOG) appendFileSync(process.env.OCS_CURSOR_TEST_LOG, JSON.stringify({
  args, cwd: process.cwd(), pid: process.pid, identity: process.env.OCS_NAME ?? null,
  codex: process.env.CODEX_THREAD_ID ?? null, claude: process.env.CLAUDECODE ?? null,
  cursorConversation: process.env.CURSOR_CONVERSATION_ID ?? null, consoleState: consoleState(),
}) + "\n");

if (args[0] === "create-chat") {
  await new Promise((wait) => setTimeout(wait, Number(process.env.OCS_CURSOR_TEST_CREATE_DELAY ?? 0)));
  if (process.env.OCS_CURSOR_TEST_CREATE_FAIL === "1") { console.error("Error: Authentication required."); process.exit(1); }
  // Exit 0 with no id and nothing on stderr: the shape of the unexplained live failure.
  if (process.env.OCS_CURSOR_TEST_CREATE_EMPTY === "1") process.exit(0);
  console.log(CHAT);
  process.exit(0);
}
await new Promise((wait) => setTimeout(wait, Number(process.env.OCS_CURSOR_TEST_DELAY ?? 0)));
if (process.env.OCS_CURSOR_TEST_FAIL === "1") {
  console.error("Error: model refused https://example.invalid/secret");
  process.exit(1);
}
const chat = args[args.indexOf("--resume") + 1];
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, duration_ms: 1, duration_api_ms: 1,
  result: process.env.OCS_CURSOR_TEST_LARGE === "1" ? "结果".repeat(20000) : process.env.OCS_CURSOR_TEST_RESULT ?? "FAKE_CURSOR_OK", session_id: chat, request_id: "r-1" }));
