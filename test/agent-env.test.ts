import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyAgentEnv, genericAgentName } from "../src/agent-env.ts";
import { agyEnvironment } from "../src/agy-worker.ts";
import { stripSessionEnv } from "../src/claude-channel.ts";
import { cursorEnvironment } from "../src/cursor-worker.ts";
import { LAN_DAEMON_ENV_STRIP } from "../src/lan-daemon.ts";
import { SESSION_ENV_KEYS } from "../src/wake-queue.ts";

const ID = "12345678-1234-4234-8234-123456789abc";
const applied = (env: NodeJS.ProcessEnv) => { applyAgentEnv(env); return env; };

describe("AGENT_HOST / AGENT_SESSION_ID", () => {
  test("a known host's id lands in that host's own variable", () => {
    for (const [host, key] of [["claude", "CLAUDE_CODE_SESSION_ID"], ["codex", "CODEX_THREAD_ID"], ["pi", "PI_SESSION_ID"],
      ["opencode", "OCS_OPENCODE_SESSION_ID"], ["Grok", "GROK_SESSION_ID"], ["hermes", "HERMES_SESSION_ID"]] as const) {
      expect(applied({ AGENT_HOST: host, AGENT_SESSION_ID: ID })[key]).toBe(ID);
    }
  });

  test("a session already marked by its own tool wins", () => {
    const env = applied({ AGENT_HOST: "grok", AGENT_SESSION_ID: ID, CODEX_THREAD_ID: "other" });
    expect(env.GROK_SESSION_ID).toBeUndefined();
    expect(env.CODEX_THREAD_ID).toBe("other");
  });

  test("any other host gets a stable, valid sender name", () => {
    expect(genericAgentName({ AGENT_HOST: "examplebot", AGENT_SESSION_ID: "s-1" })).toBe("examplebot-s-1");
    expect(genericAgentName({ AGENT_SESSION_ID: "s-1" })).toBe("agent-s-1");
    expect(genericAgentName({ AGENT_HOST: "examplebot", AGENT_SESSION_ID: "thread/42 x" })).toMatch(/^examplebot-[0-9a-f]{8}$/);
    expect(genericAgentName({ AGENT_HOST: "bad host", AGENT_SESSION_ID: "s-1" })).toBeNull();
    expect(genericAgentName({ AGENT_HOST: "examplebot" })).toBeNull();
    // An invalid id for a known host must not turn into a made-up address of that host.
    expect(genericAgentName({ AGENT_HOST: "grok", AGENT_SESSION_ID: "nonsense" })).toBeNull();
  });

  test("ocs whoami reports it from a real process", () => {
    const home = mkdtempSync(join(tmpdir(), "ocs-agent-env-"));
    const cli = join(import.meta.dir, "../src/cli.ts");
    try {
      const whoami = (extra: Record<string, string>, ...args: string[]) => {
        const r = Bun.spawnSync([process.execPath, cli, "whoami", ...args], {
          env: { PATH: process.env.PATH ?? "", HOME: home, OCS_HOME: home, OCS_CLAUDE_NATIVE_SESSIONS_DIR: join(home, "claude"),
            OCS_NO_UPDATE_CHECK: "1", OCS_LANG: "en", ...extra } });
        return r.stdout.toString() + r.stderr.toString();
      };
      const bot = { AGENT_HOST: "examplebot", AGENT_SESSION_ID: "s-1" };
      expect(whoami(bot).trim()).toBe("examplebot-s-1");
      expect(JSON.parse(whoami(bot, "--json"))).toMatchObject({ host: "examplebot", id: "examplebot-s-1" });
      expect(JSON.parse(whoami({ AGENT_HOST: "grok", AGENT_SESSION_ID: ID }, "--json"))).toMatchObject({ host: "grok", id: `grok-${ID}` });
      expect(whoami({ OCS_NAME: "tester" }, "--json")).toContain("cannot tell who you are");
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 30_000);

  test("processes ocs starts do not inherit the identity", () => {
    const env = { AGENT_HOST: "examplebot", AGENT_SESSION_ID: "s-1" };
    for (const key of Object.keys(env)) {
      expect(LAN_DAEMON_ENV_STRIP).toContain(key);
      expect(SESSION_ENV_KEYS).toContain(key);
      for (const clean of [stripSessionEnv(env), agyEnvironment(env), cursorEnvironment(env)]) expect(clean[key]).toBeUndefined();
    }
  });
});
