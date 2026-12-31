// 本机装了哪些工具（#152）：技能、插件、扩展只给装了的工具写，`ocs doctor` 用同一份判断。
//
// 证据二选一：命令在 PATH（或它自己的安装目录）里；或者它的配置 / 数据目录里有它自己写的东西。
// ocs 和别的技能安装器写的文件不算——旧版 ocs 不管装没装都会写，那些目录说明不了什么。
// 检测漏了可以 `ocs skill install --for <工具>` 指定，记在 $OCS_HOME/skill-targets.json，以后升级和 doctor 都算上。
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { openCodeConfigDir } from "./opencode-plugin.ts";
import { piAgentDir } from "./pi-extension.ts";
import { onPath } from "./spawn.ts";
import { ocsHome } from "./store.ts";

export type SkillTarget = "claude" | "codex" | "pi" | "opencode" | "grok";
export const SKILL_TARGETS: readonly SkillTarget[] = ["claude", "codex", "pi", "opencode", "grok"];

const abs = (path: string | undefined): string[] => path !== undefined && isAbsolute(path) ? [path] : [];

/** 目录里除了 ignore 还有别的东西。读不到当没有。 */
function hasOther(dir: string, ignore: readonly string[]): boolean {
  try {
    return readdirSync(dir).some((name) => name !== ".DS_Store" && !ignore.some((i) => i.endsWith("*") ? name.startsWith(i.slice(0, -1)) : name === i));
  } catch {
    return false;
  }
}

const SESSION_ENV: Record<SkillTarget, readonly string[]> = {
  claude: ["CLAUDE_CODE_SESSION_ID"],
  codex: ["CODEX_THREAD_ID"],
  pi: ["PI_SESSION_ID", "OCS_PI_SESSION_ID"],
  opencode: ["OCS_OPENCODE_SESSION_ID"],
  grok: ["GROK_SESSION_ID"],
};

/** 没有证据返回 false；宁可多认（多写一份技能），也不把在用的工具漏掉。 */
export function toolInstalled(target: SkillTarget, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): boolean {
  const bin = (name: string, ...dirs: string[]) => onPath(name, env) ||
    dirs.some((dir) => existsSync(join(dir, name)) || (process.platform === "win32" && existsSync(join(dir, name + ".exe"))));
  const local = join(home, ".local", "bin");
  // 就在它的会话里运行：当然装了。
  if (SESSION_ENV[target].some((key) => (env[key] ?? "") !== "")) return true;
  switch (target) {
    case "claude":
      // settings.json 及其备份可能是 `ocs doctor --accept-messages`（以前是 `--fix`）写的。
      return bin("claude", local, join(home, ".claude", "local")) || existsSync(join(home, ".claude.json")) ||
        [join(home, ".claude"), ...abs(env.CLAUDE_CONFIG_DIR)].some((dir) => hasOther(dir, ["skills", "settings.json*"]));
    case "codex":
      return bin("codex", local) || [join(home, ".codex"), ...abs(env.CODEX_HOME)].some((dir) => hasOther(dir, ["skills"]));
    case "pi": {
      const agent = piAgentDir(env, home);
      return bin("pi", local) || hasOther(join(home, ".pi"), ["agent"]) || hasOther(agent, ["skills", "extensions"]) || hasOther(join(agent, "extensions"), ["ocs.ts*"]);
    }
    case "opencode": {
      const config = openCodeConfigDir(env, home);
      const data = abs(env.XDG_DATA_HOME)[0] ?? join(home, ".local", "share");
      return bin("opencode", local, join(home, ".opencode", "bin")) || hasOther(join(data, "opencode"), []) ||
        hasOther(config, ["skills", "plugins"]) || hasOther(join(config, "plugins"), ["ocs.js*"]);
    }
    case "grok": {
      const dir = env.GROK_HOME || join(home, ".grok");
      return bin("grok", local, join(dir, "bin")) || hasOther(dir, ["skills"]);
    }
  }
}

const rememberedPath = (env: NodeJS.ProcessEnv) => join(ocsHome(env), "skill-targets.json");

/** 用户指定过、但检测不到的工具。 */
export function rememberedTargets(env: NodeJS.ProcessEnv = process.env): SkillTarget[] {
  try {
    const raw = JSON.parse(readFileSync(rememberedPath(env), "utf8")) as { targets?: unknown };
    return Array.isArray(raw.targets) ? SKILL_TARGETS.filter((t) => (raw.targets as unknown[]).includes(t)) : [];
  } catch {
    return [];
  }
}

export function rememberTargets(targets: readonly SkillTarget[], env: NodeJS.ProcessEnv = process.env): void {
  const path = rememberedPath(env);
  if (targets.length === 0) {
    try { unlinkSync(path); } catch { /* none */ }
    return;
  }
  mkdirSync(ocsHome(env), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ targets }) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/** 默认的安装对象：检测到的，加上用户指定过的。 */
export function activeTargets(env: NodeJS.ProcessEnv = process.env, home?: string): SkillTarget[] {
  const kept = rememberedTargets(env);
  return SKILL_TARGETS.filter((t) => kept.includes(t) || toolInstalled(t, env, home));
}

/** `--for` 的值：逗号分隔的工具名、`all`；认不出返回 null。 */
export function parseTargets(value: string): SkillTarget[] | null {
  const names = value.split(",").map((s) => s.trim().toLowerCase()).filter((s) => s !== "");
  if (names.length === 0) return null;
  if (names.includes("all")) return names.length === 1 ? [...SKILL_TARGETS] : null;
  return names.every((n) => (SKILL_TARGETS as readonly string[]).includes(n)) ? SKILL_TARGETS.filter((t) => names.includes(t)) : null;
}
