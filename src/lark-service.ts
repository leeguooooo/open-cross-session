// The lark poller under the login service manager (launchd / systemd --user) once its login item is on.
//
// Started from a shell, the poller is a child of whatever terminal or agent session ran `ocs lark …` and can
// go down with it (a tool shell's process group, a closed terminal). A --keep membership has to outlive that:
// once the login item exists, (re)starts go through the service manager so the poller belongs to it.
import { spawnSync } from "node:child_process";
import type { AutostartPlan } from "./lan-autostart.ts";

export type ServiceExec = (cmd: string, args: string[]) => { status: number | null; stdout: string };

const realExec: ServiceExec = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
  return { status: r.status, stdout: typeof r.stdout === "string" ? r.stdout : "" };
};

export interface PollerService {
  /** The pid the service manager runs the poller as; null when it does not run it. */
  pid(): number | null;
  /**
   * Have the manager (re)start the poller from the login item. A job that is loaded with the current program
   * arguments is restarted in place (`kickstart -k`): one atomic launchd call, so a caller that dies halfway
   * never leaves the login item unloaded (#134). Only a job loaded with other arguments is unloaded and reloaded.
   * The manager stops the poller it runs itself; stop any other poller first (one poller per OCS_HOME).
   */
  start(reload?: boolean): Promise<boolean>;
  /** Whether the login item is loaded at all (false: it will not start the poller until reloaded). */
  loaded?(): boolean;
}

/** The program arguments a plist starts, unescaped. */
export function plistArguments(content: string): string[] {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(content)?.[1] ?? "";
  return [...block.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1]!
    .replace(/&quot;/g, "\"").replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&"));
}

/** The `arguments = { … }` block of `launchctl print`. */
function printedArguments(print: string): string[] | null {
  const block = /^\targuments = \{\n([\s\S]*?)^\t\}$/m.exec(print)?.[1];
  return block === undefined ? null : block.split("\n").map((l) => l.trim()).filter((l) => l !== "");
}

export const LARK_SERVICE_LABEL = "com.leeguooooo.ocs.lark";
/** bootstrap attempts after a bootout, 500 ms apart: 20 s, four times launchd's exit timeout. */
export const BOOTSTRAP_TRIES = 40;

export function pollerService(plan: AutostartPlan, platform: NodeJS.Platform, uid: number, exec: ServiceExec = realExec,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): PollerService | null {
  if (plan.kind !== "file") return null;
  if (platform === "darwin") {
    const domain = "gui/" + String(uid);
    const target = domain + "/" + LARK_SERVICE_LABEL;
    return {
      pid: () => {
        const r = exec("launchctl", ["print", target]);
        if (r.status !== 0) return null;
        const m = /^\tpid = (\d+)$/m.exec(r.stdout);
        return m === null ? null : Number(m[1]);
      },
      loaded: () => exec("launchctl", ["print", target]).status === 0,
      start: async (reload = false) => {
        const print = exec("launchctl", ["print", target]);
        if (print.status === 0) {
          const want = plistArguments(plan.content);
          const have = printedArguments(print.stdout);
          const same = have !== null && have.length === want.length && have.every((a, i) => a === want[i]);
          if (same && !reload && exec("launchctl", ["kickstart", "-k", target]).status === 0) return true;
          // Loaded with other arguments (another ocs install): a loaded job keeps the arguments it was loaded with.
          exec("launchctl", ["bootout", target]);
        }
        // bootout finishes asynchronously, and only once the poller has exited: launchd gives it 5 s ("exit
        // timeout") before SIGKILL, and a poller in the middle of a round takes that long. Retry for well past it:
        // giving up early is what leaves the login item unloaded (#134).
        for (let i = 0; i < BOOTSTRAP_TRIES; i++) {
          if (exec("launchctl", ["bootstrap", domain, plan.path]).status === 0) return true; // RunAtLoad starts it
          await pause(500);
        }
        return false;
      },
    };
  }
  if (platform === "linux" && plan.unit !== undefined) {
    const unit = plan.unit;
    return {
      pid: () => {
        const r = exec("systemctl", ["--user", "show", "-p", "MainPID", "--value", unit]);
        const n = Number(r.stdout.trim());
        return r.status === 0 && Number.isInteger(n) && n > 0 ? n : null;
      },
      loaded: () => exec("systemctl", ["--user", "is-enabled", unit]).status === 0,
      start: async () => {
        exec("systemctl", ["--user", "daemon-reload"]);
        return exec("systemctl", ["--user", "restart", unit]).status === 0;
      },
    };
  }
  return null;
}
