import { expect, test } from "bun:test";
import { briefInput, codexTaskState, lastAssistantText, oneLine, peekEntries } from "../src/peek.ts";

const J = (v: unknown) => JSON.stringify(v);

test("peek: Claude record → inputs, replies, tool calls and results, oldest first; host-injected text is skipped", () => {
  const lines = [
    J({ type: "user", message: { role: "user", content: "<system-reminder>x</system-reminder>" } }),
    J({ type: "user", isMeta: true, message: { role: "user", content: "meta" } }),
    J({ type: "user", message: { role: "user", content: "fix the login bug" } }),
    J({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Looking." }, { type: "tool_use", name: "Bash", input: { command: "git status", description: "d" } }] } }),
    J({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "clean", is_error: false }] } }),
    J({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: [{ type: "text", text: "boom" }], is_error: true }] } }),
    J({ type: "assistant", isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "subagent" }] } }),
    J({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done: PR #5." }] } }),
    "not json",
  ];
  expect(peekEntries("claude", lines)).toEqual([
    { role: "user", text: "fix the login bug" },
    { role: "assistant", text: "Looking." },
    { role: "tool", text: "Bash git status" },
    { role: "result", text: "clean" },
    { role: "error", text: "boom" },
    { role: "assistant", text: "Done: PR #5." },
  ]);
  expect(peekEntries("claude", lines, 2).map((e) => e.role)).toEqual(["error", "assistant"]);
  expect(lastAssistantText("claude", lines)).toBe("Done: PR #5.");
});

test("peek: Codex record and its busy / idle state", () => {
  const lines = [
    J({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } }),
    J({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /w\n\n<INSTRUCTIONS>x</INSTRUCTIONS>" }] } }),
    J({ type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "dev" }] } }),
    J({ type: "event_msg", payload: { type: "task_started" } }),
    J({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "add a test" }] } }),
    J({ type: "response_item", payload: { type: "function_call", name: "shell", arguments: J({ command: ["bun", "test"] }) } }),
    J({ type: "response_item", payload: { type: "function_call_output", output: "3 pass" } }),
    J({ type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch" } }),
    J({ type: "response_item", payload: { type: "custom_tool_call_output", output: "Success" } }),
    J({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Added." }] } }),
  ];
  expect(peekEntries("codex", lines)).toEqual([
    { role: "user", text: "add a test" },
    { role: "tool", text: "shell bun test" },
    { role: "result", text: "3 pass" },
    { role: "tool", text: "apply_patch *** Begin Patch" },
    { role: "result", text: "Success" },
    { role: "assistant", text: "Added." },
  ]);
  expect(codexTaskState(lines)).toBe("busy");
  expect(codexTaskState([...lines, J({ type: "event_msg", payload: { type: "task_complete" } })])).toBe("idle");
  expect(codexTaskState([])).toBeNull();
  expect(codexTaskState([...lines, J({ type: "event_msg", payload: { type: "turn_aborted" } })])).toBe("idle");
});

test("peek: Pi record", () => {
  const lines = [
    J({ type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } }),
    J({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "a.ts" } }, { type: "text", text: "ok" }] } }),
    J({ type: "message", message: { role: "toolResult", isError: true, content: [{ type: "text", text: "nope" }] } }),
  ];
  expect(peekEntries("pi", lines)).toEqual([
    { role: "user", text: "hi" }, { role: "tool", text: "read a.ts" }, { role: "assistant", text: "ok" }, { role: "error", text: "nope" },
  ]);
});

test("peek helpers keep one short line", () => {
  expect(oneLine("a\n\n  b", 10)).toBe("a b");
  expect(oneLine("x\u001b]0;pwned\u0007\u001b[2Jy\u009bz")).toBe("x]0;pwned[2Jyz");
  expect(oneLine("x".repeat(20), 10)).toBe("x".repeat(9) + "…");
  expect(briefInput({ file_path: "/a", x: 1 })).toBe("/a");
  expect(briefInput("not json")).toBe("not json");
  expect(briefInput({ z: 1 })).toBe('{"z":1}');
});
