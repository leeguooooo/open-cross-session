import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { pollerService, type ServiceExec } from "../src/lark-service.ts";
import { codeStamp, ensurePoller } from "../src/lark-cli.ts";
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

test("launchd: start unloads first, then bootstraps the plist (retrying while bootout settles)", async () => {
  const calls: string[] = [];
  let tries = 0;
  const exec: ServiceExec = (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (args[0] === "bootstrap") return { status: ++tries < 3 ? 5 : 0, stdout: "" };
    return { status: 0, stdout: "" };
  };
  expect(await pollerService(plistPlan, "darwin", 501, exec, async () => {})!.start()).toBe(true);
  expect(calls[0]).toBe("launchctl bootout gui/501/com.leeguooooo.ocs.lark");
  expect(calls.slice(1)).toEqual(Array(3).fill("launchctl bootstrap gui/501 " + plistPlan.path));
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

test("no login item, or a custom interval: a running poller of the same code is left as it is", async () => {
  const p = sleeper();
  const env = homeWithPoller(p, codeStamp());
  expect(await ensurePoller(20, env, null)).toBe(p);
  let started = false;
  expect(await ensurePoller(5, env, { pid: () => null, start: async () => { started = true; return true; } })).toBe(p);
  expect(started).toBe(false);
  expect(alive(p)).toBe(true);
});
