import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { BOOTSTRAP_TRIES, plistArguments, pollerService, type ServiceExec } from "../src/lark-service.ts";
import { autostartPlan } from "../src/lan-autostart.ts";
import { codeStamp, ensurePoller, legacyContent } from "../src/lark-cli.ts";
import { larkDir, pollerPath } from "../src/lark.ts";
import { autoCleanupTempDirs, tempDir } from "./tmp";

autoCleanupTempDirs();
const children: number[] = [];
afterEach(() => { for (const pid of children.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } });
const sleeper = () => { const c = spawn("sleep", ["60"], { stdio: "ignore" }); children.push(c.pid!); return c.pid!; };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const plistPlan = { kind: "file" as const, path: "/Users/x/Library/LaunchAgents/com.leeguooooo.ocs.lark.plist", content: "" };

test("launchd: the job's own pid only, not a nested one; none when not loaded or not running", () => {
  const print = "gui/501/com.leeguooooo.ocs.lark = {\n\tstate = running\n\tpid = 4242\n\tendpoints = {\n\t\tpid = 7\n\t}\n}\n";
  const svc = (status: number, stdout: string) => pollerService(plistPlan, "darwin", 501, () => ({ status, stdout }))!;
  expect(svc(0, print).pid()).toBe(4242);
  expect(svc(0, "gui/501/x = {\n\tstate = not running\n\t\tpid = 7\n}\n").pid()).toBeNull();
  expect(svc(113, "").pid()).toBeNull();
});

const realPlan = autostartPlan("darwin", ["/Users/x/.local/bin/ocs"], {}, "/Users/x", {
  label: "com.leeguooooo.ocs.lark", args: ["lark", "serve"], unit: "ocs-lark.service", description: "d", windows: null, restartOnFailure: true,
}) as { kind: "file"; path: string; content: string };
const printed = (args: string[]) => "gui/501/com.leeguooooo.ocs.lark = {\n\tstate = running\n\n\tprogram = " + args[0] +
  "\n\targuments = {\n" + args.map((a) => "\t\t" + a + "\n").join("") + "\t}\n\n\tpid = 4242\n}\n";

test("launchd: a loaded job with the same program is restarted in place, never unloaded (#134)", async () => {
  const calls: string[] = [];
  const exec: ServiceExec = (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    return { status: 0, stdout: args[0] === "print" ? printed(["/Users/x/.local/bin/ocs", "lark", "serve"]) : "" };
  };
  expect(await pollerService(realPlan, "darwin", 501, exec, async () => {})!.start()).toBe(true);
  expect(calls).toEqual(["launchctl print gui/501/com.leeguooooo.ocs.lark", "launchctl kickstart -k gui/501/com.leeguooooo.ocs.lark"]);
  expect(calls.some((c) => c.includes("bootout"))).toBe(false);
});

test("launchd: not loaded → bootstrap; loaded with other arguments (or a reload) → unload, then bootstrap", async () => {
  for (const [print, reload, wantBootout] of [[null, false, false], [["/opt/old/ocs", "lark", "serve"], false, true], [["/Users/x/.local/bin/ocs", "lark", "serve"], true, true]] as const) {
    const calls: string[] = [];
    let tries = 0;
    const exec: ServiceExec = (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (args[0] === "print") return print === null ? { status: 113, stdout: "" } : { status: 0, stdout: printed([...print]) };
      if (args[0] === "bootstrap") return { status: ++tries < 3 ? 5 : 0, stdout: "" };
      return { status: 0, stdout: "" };
    };
    expect(await pollerService(realPlan, "darwin", 501, exec, async () => {})!.start(reload)).toBe(true);
    expect(calls.includes("launchctl bootout gui/501/com.leeguooooo.ocs.lark")).toBe(wantBootout);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(calls.filter((c) => c.includes("bootstrap"))).toEqual(Array(3).fill("launchctl bootstrap gui/501 " + realPlan.path));
  }
});

test("launchd: after a bootout, bootstrap keeps trying for well past launchd's 5 s exit timeout", async () => {
  let waited = 0;
  let tries = 0;
  const exec: ServiceExec = (cmd, args) => {
    if (args[0] === "print") return { status: 0, stdout: printed(["/opt/old/ocs", "lark", "serve"]) };
    if (args[0] === "bootstrap") return { status: ++tries <= 12 ? 5 : 0, stdout: "" }; // the old poller takes ~6 s to exit
    return { status: 0, stdout: "" };
  };
  expect(await pollerService(realPlan, "darwin", 501, exec, async (ms) => { waited += ms; })!.start()).toBe(true);
  expect(waited).toBeGreaterThanOrEqual(6000);
  expect(BOOTSTRAP_TRIES * 500).toBeGreaterThanOrEqual(15_000);
});

test("the lark login item restarts a crashed poller but not one that exited on its own", () => {
  expect(realPlan.content).toContain("<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>");
  expect(plistArguments(realPlan.content)).toEqual(["/Users/x/.local/bin/ocs", "lark", "serve"]);
  const lan = autostartPlan("darwin", ["/b/ocs"], {}, "/Users/x") as { content: string };
  expect(lan.content).toContain("<key>KeepAlive</key>\n  <false/>");
  const unit = autostartPlan("linux", ["/b/ocs"], {}, "/h", { label: "l", args: ["lark", "serve"], unit: "u", description: "d", windows: null, restartOnFailure: true }) as { content: string };
  expect(unit.content).toContain("Restart=on-failure");
});

test("systemd: MainPID 0 is not running; start restarts the unit", async () => {
  const unitPlan = { kind: "file" as const, path: "/h/.config/systemd/user/ocs-lark.service", content: "", unit: "ocs-lark.service" };
  const calls: string[] = [];
  const exec = (pid: string): ServiceExec => (cmd, args) => { calls.push([cmd, ...args].join(" ")); return { status: 0, stdout: pid + "\n" }; };
  expect(pollerService(unitPlan, "linux", 1000, exec("0"))!.pid()).toBeNull();
  const svc = pollerService(unitPlan, "linux", 1000, exec("321"))!;
  expect(svc.pid()).toBe(321);
  expect(await svc.start()).toBe(true);
  expect(calls).toContain("systemctl --user restart ocs-lark.service");
  expect(pollerService({ kind: "registry", key: "k", value: "v", data: "d" }, "win32", 0)).toBeNull();
});

function homeWithPoller(pid: number, code: string): NodeJS.ProcessEnv {
  const env = { OCS_HOME: tempDir("ocs-lsvc-") };
  mkdirSync(larkDir(env), { recursive: true });
  writeFileSync(pollerPath(env), JSON.stringify({ pid, interval: 20, started: Date.now(), code }));
  return env;
}

test("a poller started from a shell is handed to the login service: stopped, then started by the manager", async () => {
  const shellPoller = sleeper();
  const env = homeWithPoller(shellPoller, codeStamp());
  let managed = 0;
  const service = {
    pid: () => (managed === 0 ? null : managed),
    start: async () => {
      expect(alive(shellPoller)).toBe(false); // only once the old one is gone (one poller per OCS_HOME)
      managed = sleeper();
      writeFileSync(pollerPath(env), JSON.stringify({ pid: managed, interval: 20, started: Date.now(), code: codeStamp() }));
      return true;
    },
  };
  expect(await ensurePoller(20, env, service)).toBe(managed);
  expect(managed).not.toBe(0);
  // Already the manager's, same code: left alone.
  let restarted = false;
  expect(await ensurePoller(20, env, { pid: () => managed, start: async () => { restarted = true; return true; } })).toBe(managed);
  expect(restarted).toBe(false);
});

test("the manager's own poller on an older build is restarted by the manager, never stopped by us first (#134)", async () => {
  const old = sleeper();
  const env = homeWithPoller(old, "old-build");
  let managed = old;
  const service = {
    pid: () => managed,
    start: async () => {
      expect(alive(old)).toBe(true); // we did not stop it: the manager restarts it in one step
      process.kill(old, "SIGKILL");
      managed = sleeper();
      writeFileSync(pollerPath(env), JSON.stringify({ pid: managed, interval: 20, started: Date.now(), code: codeStamp() }));
      return true;
    },
  };
  expect(await ensurePoller(20, env, service)).toBe(managed);
  expect(managed).not.toBe(old);
});

test("a manager restart that fails leaves the manager's poller alone (no SIGTERM: a clean exit is not restarted)", async () => {
  const old = sleeper();
  const env = homeWithPoller(old, "old-build");
  expect(await ensurePoller(20, env, { pid: () => old, start: async () => false })).toBe(old);
  expect(alive(old)).toBe(true);
});

test("only a login item written by an older ocs with the same settings is migrated", () => {
  const legacy = legacyContent(realPlan.content);
  expect(legacy).not.toBe(realPlan.content);
  expect(legacy).toContain("<key>KeepAlive</key>\n  <false/>\n  <key>ProcessType</key>");
  // Another OCS_HOME (environment block) or program: not the legacy form of this plan.
  const other = autostartPlan("darwin", ["/Users/x/.local/bin/ocs"], { OCS_HOME: "/elsewhere" }, "/Users/x", {
    label: "com.leeguooooo.ocs.lark", args: ["lark", "serve"], unit: "ocs-lark.service", description: "d", windows: null, restartOnFailure: true,
  }) as { content: string };
  expect(legacyContent(other.content)).not.toBe(legacy);
  const unit = autostartPlan("linux", ["/b/ocs"], {}, "/h", { label: "l", args: ["lark", "serve"], unit: "u", description: "d", windows: null, restartOnFailure: true }) as { content: string };
  expect(legacyContent(unit.content)).toContain("Restart=no\n");
});

test("concurrent ensurePoller calls take turns: one restart, not one per caller (#134)", async () => {
  const old = sleeper();
  const env = homeWithPoller(old, "old-build");
  let managed = old;
  let starts = 0;
  const service = {
    pid: () => managed,
    start: async () => {
      starts++;
      await new Promise((r) => setTimeout(r, 200));
      try { process.kill(managed, "SIGKILL"); } catch { /* gone */ }
      managed = sleeper();
      writeFileSync(pollerPath(env), JSON.stringify({ pid: managed, interval: 20, started: Date.now(), code: codeStamp() }));
      return true;
    },
  };
  const pids = await Promise.all([ensurePoller(20, env, service), ensurePoller(20, env, service), ensurePoller(20, env, service)]);
  expect(starts).toBe(1);
  expect(new Set(pids)).toEqual(new Set([managed]));
});

test("no login item, or a custom interval: a running poller of the same code is left as it is", async () => {
  const p = sleeper();
  const env = homeWithPoller(p, codeStamp());
  expect(await ensurePoller(20, env, null)).toBe(p);
  let started = false;
  expect(await ensurePoller(5, env, { pid: () => null, start: async () => { started = true; return true; } })).toBe(p);
  expect(started).toBe(false);
  expect(alive(p)).toBe(true);
});
