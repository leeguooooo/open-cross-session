import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SKILL_TARGETS, activeTargets, parseTargets, rememberTargets, rememberedTargets, toolInstalled, type SkillTarget } from "../src/skill-targets.ts";
import { autoCleanupTempDirs, tempDir } from "./tmp";

autoCleanupTempDirs();
const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const put = (path: string, text = "x") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

/** Everything older releases wrote on every machine, whether the tool was there or not. */
const OLD_OCS_FILES = [
  ".claude/skills/ocs/SKILL.md", ".claude/settings.json", ".claude/settings.json.bak-1", ".codex/skills/ocs/SKILL.md", ".grok/skills/ocs/SKILL.md",
  ".pi/agent/skills/ocs/SKILL.md", ".pi/agent/extensions/ocs.ts", ".config/opencode/skills/ocs/SKILL.md", ".config/opencode/plugins/ocs.js", ".agents/skills/ocs/SKILL.md",
];

function machine() {
  const home = tempDir("ocs-targets-");
  const bin = join(home, "bin");
  mkdirSync(bin);
  const env: Record<string, string> = { HOME: home, PATH: bin + ":/usr/bin:/bin", OCS_HOME: join(home, ".ocs"), OCS_LANG: "en", OCS_NO_UPDATE_CHECK: "1", OCS_UPGRADE_CHECK: "0" };
  const tool = (name: string) => { put(join(bin, name), "#!/bin/sh\nexit 0\n"); chmodSync(join(bin, name), 0o755); };
  const ocs = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, CLI, ...args], { env, stdin: "ignore" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  return { home, env, tool, ocs, has: (path: string) => existsSync(join(home, path)) };
}

test("files an earlier ocs left behind do not make a tool installed", () => {
  const m = machine();
  for (const file of OLD_OCS_FILES) put(join(m.home, file));
  for (const target of SKILL_TARGETS) expect([target, toolInstalled(target, m.env, m.home)]).toEqual([target, false]);
});

test("a command on PATH, the tool's own files, or running inside it is enough", () => {
  const own: Record<SkillTarget, string> = {
    claude: ".claude/projects/p/x.jsonl", codex: ".codex/config.toml", pi: ".pi/agent/settings.json", opencode: ".local/share/opencode/log/x", grok: ".grok/config.toml",
  };
  const inside: Record<SkillTarget, string> = {
    claude: "CLAUDE_CODE_SESSION_ID", codex: "CODEX_THREAD_ID", pi: "PI_SESSION_ID", opencode: "OCS_OPENCODE_SESSION_ID", grok: "GROK_SESSION_ID",
  };
  for (const target of SKILL_TARGETS) {
    const byCommand = machine();
    byCommand.tool(target);
    expect(activeTargets(byCommand.env, byCommand.home)).toEqual([target]);
    const byFiles = machine();
    for (const file of OLD_OCS_FILES) put(join(byFiles.home, file));
    put(join(byFiles.home, own[target]));
    expect(activeTargets(byFiles.env, byFiles.home)).toEqual([target]);
    const byEnv = machine();
    expect(activeTargets({ ...byEnv.env, [inside[target]]: "x" }, byEnv.home)).toEqual([target]);
  }
  // Another extension or plugin beside ours is the user's.
  const m = machine();
  put(join(m.home, ".pi/agent/extensions/mine.ts"));
  put(join(m.home, ".config/opencode/plugins/mine.js"));
  expect(activeTargets(m.env, m.home)).toEqual(["pi", "opencode"]);
});

test("--for values and the remembered list", () => {
  expect(parseTargets("pi, codex")).toEqual(["codex", "pi"]);
  expect(parseTargets("all")).toEqual([...SKILL_TARGETS]);
  for (const bad of ["", "cursor", "codex,vim", "all,codex"]) expect(parseTargets(bad)).toBeNull();
  const m = machine();
  expect(rememberedTargets(m.env)).toEqual([]);
  rememberTargets(["grok"], m.env);
  expect(rememberedTargets(m.env)).toEqual(["grok"]);
  writeFileSync(join(m.env.OCS_HOME!, "skill-targets.json"), "{broken");
  expect(rememberedTargets(m.env)).toEqual([]);
});

test("only Codex installed: skill install and doctor --fix write for Codex alone", () => {
  const m = machine();
  m.tool("codex");
  const install = m.ocs("skill", "install");
  expect(install.code).toBe(0);
  expect(m.has(".codex/skills/ocs/SKILL.md")).toBe(true);
  expect(install.out).toContain("skipped: Claude Code, Pi, OpenCode, Grok");
  const fix = m.ocs("doctor", "--fix");
  expect(fix.code).toBe(0);
  expect(fix.out).toContain("OpenCode was not found on this computer; skipped");
  expect(fix.out).not.toContain("extension missing");
  for (const dir of [".claude", ".grok", ".pi", ".config"]) expect([dir, m.has(dir)]).toEqual([dir, false]);
}, 60_000);

test("nothing installed: the CLI works, no folder is created, and a later install picks a new tool up", () => {
  const m = machine();
  const none = m.ocs("skill", "install");
  expect(none.code).toBe(0);
  expect(none.out).toContain("no supported tool found");
  for (const dir of [".claude", ".codex", ".grok", ".pi", ".config"]) expect([dir, m.has(dir)]).toEqual([dir, false]);
  m.tool("pi");
  expect(m.ocs("skill", "install").code).toBe(0);
  expect(m.has(".pi/agent/extensions/ocs.ts")).toBe(true);
  expect(m.has(".pi/agent/skills/ocs/SKILL.md")).toBe(true);
}, 60_000);

test("--for installs a tool that was missed, and later installs and doctor keep it up to date; auto forgets it", () => {
  const m = machine();
  m.tool("codex");
  expect(m.ocs("skill", "install", "--for", "grok").code).toBe(0);
  expect(m.has(".grok/skills/ocs/SKILL.md")).toBe(true);
  expect(m.has(".codex/skills/ocs/SKILL.md")).toBe(false);
  writeFileSync(join(m.home, ".grok/skills/ocs/SKILL.md"), "old");
  expect(m.ocs("skill", "targets").out).toBe("codex\ngrok\n");
  expect(m.ocs("skill", "install").code).toBe(0);
  expect(readFileSync(join(m.home, ".grok/skills/ocs/SKILL.md"), "utf8")).toContain("name: ocs");
  expect(m.has(".codex/skills/ocs/SKILL.md")).toBe(true);
  expect(m.ocs("skill", "install", "--for", "auto").code).toBe(0);
  expect(m.ocs("skill", "targets").out).toBe("codex\n");
  const bad = m.ocs("skill", "install", "--for", "vim");
  expect(bad.code).toBe(1);
  expect(bad.err).toContain("claude, codex, pi, opencode, grok");
}, 60_000);

test("upgrading: tools in use are refreshed, leftovers of tools not here are listed and never deleted", () => {
  const m = machine();
  for (const file of OLD_OCS_FILES) put(join(m.home, file), "old");
  m.tool("codex");
  put(join(m.home, ".claude/projects/p/x.jsonl"));
  const install = m.ocs("skill", "install");
  for (const file of [".codex/skills/ocs/SKILL.md", ".claude/skills/ocs/SKILL.md"]) expect(readFileSync(join(m.home, file), "utf8")).toContain("name: ocs");
  for (const file of [".grok/skills/ocs/SKILL.md", ".pi/agent/extensions/ocs.ts", ".config/opencode/plugins/ocs.js"]) {
    expect(readFileSync(join(m.home, file), "utf8")).toBe("old");
    expect(install.out).toContain(join(m.home, file));
  }
}, 60_000);
