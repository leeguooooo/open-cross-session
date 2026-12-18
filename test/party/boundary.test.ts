import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Agent party is an add-on kept in src/party/ (docs/party.md). Core ocs may reach it only through the
// ocs lark command layer; party may use the core library but never the command layers above it.
const SRC = join(import.meta.dir, "..", "..", "src");
const imports = (file: string) => [...readFileSync(file, "utf8").matchAll(/from\s+"([^"]+)"|import\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1] ?? m[2]!);

test("only src/lark-cli.ts imports agent party", () => {
  const offenders = readdirSync(SRC).filter((f) => f.endsWith(".ts") && f !== "lark-cli.ts")
    .filter((f) => imports(join(SRC, f)).some((i) => i.startsWith("./party/")));
  expect(offenders).toEqual([]);
});

test("agent party does not import the command layers (lark-cli.ts, cli.ts)", () => {
  const dir = join(SRC, "party");
  const bad = readdirSync(dir).filter((f) => f.endsWith(".ts"))
    .flatMap((f) => imports(join(dir, f)).filter((i) => /^\.\.\/(lark-cli|cli)\.ts$/.test(i)).map((i) => f + " → " + i));
  expect(bad).toEqual([]);
});
