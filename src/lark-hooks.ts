// Install / remove the `ocs lark hook` reminder in Claude Code and Codex (docs/lark.md).
//
// Both hosts read the same PostToolUse protocol (tool_name "Bash", tool_input.command, tool_response;
// hookSpecificOutput.additionalContext is added to the model's context), so one command serves both.
// Only run when the user asks (`ocs lark hook install`); every write backs the file up first and a
// file that does not parse as a JSON object is never touched.
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { claudeSettingsPath } from "./claude-settings.ts";
import { selfCommand } from "./idle.ts";

export interface HookTarget { host: "claude" | "codex"; path: string }
export type HookChange =
  | { ok: true; changed: true; backup: string | null }
  | { ok: true; changed: false }
  | { ok: false; error: string };

export function larkHookTargets(env: NodeJS.ProcessEnv = process.env): HookTarget[] {
  const targets: HookTarget[] = [];
  const claude = claudeSettingsPath(env);
  if (existsSync(dirname(claude))) targets.push({ host: "claude", path: claude });
  const codexHome = typeof env.CODEX_HOME === "string" && env.CODEX_HOME !== "" ? env.CODEX_HOME : join(homedir(), ".codex");
  if (existsSync(codexHome)) targets.push({ host: "codex", path: join(codexHome, "hooks.json") });
  return targets;
}

/** The released binary by absolute path (hooks may run with a bare PATH); `ocs` when run from source. */
export function larkHookCommand(): string {
  const command = selfCommand();
  if (command.length === 1) return "'" + command[0]!.replace(/'/g, "'\\''") + "' lark hook";
  return "ocs lark hook";
}

const isOurs = (hook: unknown) => {
  const command = (hook as { command?: unknown } | null)?.command;
  return typeof command === "string" && /(^|[\s'/])ocs'? lark hook$/.test(command.trim());
};

type Settings = Record<string, unknown> & { hooks?: Record<string, unknown> };

function load(path: string): { settings: Settings; exists: boolean } | { error: string } {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { error: "not a JSON object" };
    return { settings: parsed as Settings, exists: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { settings: {}, exists: false };
    return { error: String(error) };
  }
}

function save(path: string, settings: Settings, exists: boolean, now: number): string | null {
  let backup: string | null = null;
  if (exists) {
    backup = path + ".ocs-backup-" + now;
    copyFileSync(path, backup);
  }
  const tmp = path + ".ocs-tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  return backup;
}

function entries(settings: Settings): unknown[] {
  const hooks = settings.hooks;
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) return [];
  const list = (hooks as Record<string, unknown>).PostToolUse;
  return Array.isArray(list) ? list : [];
}

export function installLarkHook(path: string, command: string, now = Date.now()): HookChange {
  const loaded = load(path);
  if ("error" in loaded) return { ok: false, error: loaded.error };
  const { settings, exists } = loaded;
  if (settings.hooks !== undefined && (typeof settings.hooks !== "object" || settings.hooks === null || Array.isArray(settings.hooks))) {
    return { ok: false, error: "\"hooks\" is not an object" };
  }
  const list = entries(settings);
  if (list.some((entry) => Array.isArray((entry as { hooks?: unknown })?.hooks) && (entry as { hooks: unknown[] }).hooks.some(isOurs))) {
    return { ok: true, changed: false };
  }
  settings.hooks = { ...(settings.hooks ?? {}), PostToolUse: [...list, { matcher: "Bash", hooks: [{ type: "command", command, timeout: 5 }] }] };
  return { ok: true, changed: true, backup: save(path, settings, exists, now) };
}

export function uninstallLarkHook(path: string, now = Date.now()): HookChange {
  const loaded = load(path);
  if ("error" in loaded) return { ok: false, error: loaded.error };
  const { settings, exists } = loaded;
  const list = entries(settings);
  let removed = false;
  const kept = list.flatMap((entry) => {
    const hooks = (entry as { hooks?: unknown })?.hooks;
    if (!Array.isArray(hooks) || !hooks.some(isOurs)) return [entry];
    removed = true;
    const rest = hooks.filter((hook) => !isOurs(hook));
    return rest.length === 0 ? [] : [{ ...(entry as object), hooks: rest }];
  });
  if (!removed) return { ok: true, changed: false };
  const hooks = { ...(settings.hooks as Record<string, unknown>) };
  if (kept.length === 0) delete hooks.PostToolUse; else hooks.PostToolUse = kept;
  settings.hooks = hooks;
  return { ok: true, changed: true, backup: save(path, settings, exists, now) };
}
