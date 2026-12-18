// How big a Claude session's context is right now, read from its own transcript: the input of the last model call
// (fresh + cache read + cache write). Every wake re-reads that much, so `ocs lark status` shows it for long-lived
// wake targets. Read-only and best effort: anything unclear gives null and nothing is shown.
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLAUDE_PROJECTS_DIR_ENV, readRecordTail } from "./seen-wakes.ts";

const TAIL_BYTES = 2 * 1024 * 1024;

/** The context size of the last assistant entry with usage in these transcript lines; null when there is none. */
export function lastContextTokens(lines: readonly string[]): number | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"usage"')) continue;
    let record: { type?: unknown; message?: { usage?: Record<string, unknown> } };
    try { record = JSON.parse(line) as typeof record; } catch { continue; }
    const u = record.type === "assistant" ? record.message?.usage : undefined;
    if (u === undefined || u === null || typeof u !== "object") continue;
    const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
    const total = n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens");
    if (total > 0) return total;
  }
  return null;
}

/** Context tokens of the Claude session whose id starts with `shortId` (the 8 hex of claude-<8hex>). Null when no
 * transcript, or more than one, matches. */
export function claudeContextTokens(shortId: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): number | null {
  if (!/^[0-9a-f]{8}$/.test(shortId)) return null;
  const override = env[CLAUDE_PROJECTS_DIR_ENV];
  const config = env.CLAUDE_CONFIG_DIR;
  const root = typeof override === "string" && override !== ""
    ? override
    : join(typeof config === "string" && config !== "" ? config : join(home, ".claude"), "projects");
  const list = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };
  const re = new RegExp("^" + shortId + "-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.jsonl$");
  const hits = list(root).flatMap((project) => list(join(root, project)).filter((f) => re.test(f)).map((f) => join(root, project, f)));
  if (hits.length !== 1) return null;
  return lastContextTokens(readRecordTail(hits[0]!, TAIL_BYTES));
}
