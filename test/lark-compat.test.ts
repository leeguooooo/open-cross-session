import { expect, test } from "bun:test";
import { isReservedOcsName } from "../src/names.ts";
import { PI_EXTENSION_SOURCE } from "../src/pi-extension.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { tempDir, autoCleanupTempDirs } from "./tmp";
autoCleanupTempDirs();
const CHAT = "oc_test";
const sendOut = (id: string, identity = "user") =>
  JSON.stringify(
    { ok: true, identity, data: { chat_id: CHAT, message_id: id } },
    null,
    2,
  );
test("lark is a reserved address", () => {
  expect(isReservedOcsName("lark")).toBe(true);
  expect(isReservedOcsName("Lark")).toBe(true);
});
test("Pi extension: tool_result appends the reminder after a lark-cli send through bash", async () => {
  const dir = tempDir("ocs-lark-pi-");
  const file = join(dir, "ext.mjs");
  writeFileSync(file, PI_EXTENSION_SOURCE);
  const handlers: Record<string, (event: unknown, ctx?: unknown) => unknown> =
    {};
  const mod = await import(file);
  mod.default({
    on: (name: string, fn: (event: unknown) => unknown) => {
      handlers[name] = fn;
    },
  });
  const content = [{ type: "text", text: sendOut("om_new000009") }];
  const patched = (await handlers.tool_result!({
    toolName: "bash",
    isError: false,
    input: { command: "lark-cli im +messages-send --chat-id oc_x --text hi" },
    content,
  })) as { content: Array<{ text: string }> };
  expect(patched.content).toHaveLength(2);
  expect(patched.content[1]!.text).toContain(
    "shikigami lark watch om_new000009 --as user",
  );
  expect(patched.content[1]!.text).toContain("shikigami lark unwatch");
  expect(
    await handlers.tool_result!({
      toolName: "bash",
      isError: false,
      input: { command: "ls" },
      content,
    }),
  ).toBeUndefined();
  expect(
    await handlers.tool_result!({
      toolName: "read",
      isError: false,
      input: { command: "lark-cli im +messages-send" },
      content,
    }),
  ).toBeUndefined();
});

import { join } from "node:path";
