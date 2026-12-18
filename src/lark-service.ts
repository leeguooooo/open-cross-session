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
  /** (Re)load the login item so the manager starts the poller from it. Call only with no poller running. */
  start(): Promise<boolean>;
}

export const LARK_SERVICE_LABEL = "com.leeguooooo.ocs.lark";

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
      start: async () => {
        // bootout first: a job loaded earlier keeps the program arguments it was loaded with.
        exec("launchctl", ["bootout", target]);
        for (let i = 0; i < 10; i++) {
          if (exec("launchctl", ["bootstrap", domain, plan.path]).status === 0) return true; // RunAtLoad starts it
          await pause(300); // bootout finishes asynchronously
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
      start: async () => {
        exec("systemctl", ["--user", "daemon-reload"]);
        return exec("systemctl", ["--user", "restart", unit]).status === 0;
      },
    };
  }
  return null;
}
