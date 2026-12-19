// `ocs lan autostart on|off`：登录后自动起局域网守护进程。
//
// 必须跑在用户自己的登录会话里：Windows 上 Claude 的收件箱是 `\\.\pipe\LOCAL\…`，只对同一
// 登录会话可见；macOS 的 launchd gui 域同理。所以一律用「当前用户登录项」，不用系统服务：
//   - macOS：~/Library/LaunchAgents/<label>.plist（RunAtLoad，不 KeepAlive——`ocs lan down`
//     要能真的停下来）
//   - Windows：HKCU\…\Run 值，执行 `ocs.exe lan up`（它隐藏窗口拉起守护进程后退出；直接挂
//     `_lan-daemon` 会留一个常驻控制台窗口）。不需要管理员。
//   - Linux：~/.config/systemd/user/ocs-lan.service
// 只写登录项，不顺手启动：当前要不要跑由 `ocs lan up` / `down` 决定。

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { LAN_DAEMON_COMMAND } from "./lan-daemon.ts";
import { OCS_HOME_ENV } from "./store.ts";

export const AUTOSTART_LABEL = "com.leeguooooo.ocs.lan";
const WINDOWS_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const WINDOWS_RUN_VALUE = "ocs-lan";

/** 一个登录自启的服务：lan 守护进程，或 lark 轮询进程（docs/lark.md）。 */
export interface AutostartService {
  label: string;
  /** 跟在 ocs 自身命令后面的参数。 */
  args: readonly string[];
  /** systemd user unit 文件名。 */
  unit: string;
  description: string;
  /** Windows Run 值与参数；null = 这个平台不支持。 */
  windows: { value: string; args: readonly string[] } | null;
  /** macOS：stdout/stderr 追加到这个文件（launchd 默认丢弃）。 */
  log?: string;
  /** 崩溃（非 0 退出、被信号杀）时由服务管理器拉起；正常退出（空闲退出、ocs lark stop）不拉。 */
  restartOnFailure?: boolean;
}

export const LAN_SERVICE: AutostartService = {
  label: AUTOSTART_LABEL,
  args: [LAN_DAEMON_COMMAND],
  unit: "ocs-lan.service",
  description: "ocs LAN daemon (open-cross-session)",
  windows: { value: WINDOWS_RUN_VALUE, args: ["lan", "up"] },
};

export type AutostartPlan =
  | { kind: "file"; path: string; content: string; activate?: string[]; unit?: string }
  | { kind: "registry"; key: string; value: string; data: string };

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function quoteWindows(arg: string): string {
  return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

function quoteSystemd(arg: string): string {
  return /[\s"\\]/.test(arg) ? `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : arg;
}

/** 纯函数：给定平台和自身命令，算出要写的登录项。测试直接断言它。 */
export function autostartPlan(
  platform: NodeJS.Platform,
  selfCommand: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  service: AutostartService = LAN_SERVICE,
): AutostartPlan | null {
  const ocsHome = env[OCS_HOME_ENV];
  if (platform === "darwin") {
    const args = [...selfCommand, ...service.args];
    const envBlock = typeof ocsHome === "string" && ocsHome !== ""
      ? `  <key>EnvironmentVariables</key>\n  <dict>\n    <key>${OCS_HOME_ENV}</key>\n    <string>${xmlEscape(ocsHome)}</string>\n  </dict>\n`
      : "";
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(service.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join("\n")}
  </array>
${envBlock}${service.log === undefined ? "" : `  <key>StandardOutPath</key>\n  <string>${xmlEscape(service.log)}</string>\n  <key>StandardErrorPath</key>\n  <string>${xmlEscape(service.log)}</string>\n`}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
${service.restartOnFailure === true ? "  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>\n  <key>ThrottleInterval</key>\n  <integer>30</integer>" : "  <false/>"}
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;
    return { kind: "file", path: join(home, "Library", "LaunchAgents", `${service.label}.plist`), content };
  }
  if (platform === "win32") {
    if (service.windows === null) return null;
    const prefix = typeof ocsHome === "string" && ocsHome !== ""
      ? `cmd /c set "${OCS_HOME_ENV}=${ocsHome}" && `
      : "";
    return {
      kind: "registry",
      key: WINDOWS_RUN_KEY,
      value: service.windows.value,
      data: `${prefix}${[...selfCommand, ...service.windows.args].map(quoteWindows).join(" ")}`,
    };
  }
  if (platform === "linux") {
    const envLine = typeof ocsHome === "string" && ocsHome !== "" ? `Environment=${quoteSystemd(`${OCS_HOME_ENV}=${ocsHome}`)}\n` : "";
    const content = `[Unit]
Description=${service.description}

[Service]
ExecStart=${[...selfCommand, ...service.args].map(quoteSystemd).join(" ")}
${envLine}Restart=${service.restartOnFailure === true ? "on-failure\nRestartSec=30" : "no"}

[Install]
WantedBy=default.target
`;
    return {
      kind: "file",
      path: join(home, ".config", "systemd", "user", service.unit),
      content,
      activate: ["systemctl", "--user", "enable", service.unit],
      unit: service.unit,
    };
  }
  return null;
}

export function enableAutostart(plan: AutostartPlan): string {
  if (plan.kind === "file") {
    mkdirSync(dirname(plan.path), { recursive: true });
    writeFileSync(plan.path, plan.content, { mode: 0o644 });
    if (plan.activate !== undefined) {
      const [cmd, ...args] = plan.activate;
      spawnSync(cmd!, args, { stdio: "ignore" });
    }
    return plan.path;
  }
  const out = spawnSync("reg", ["add", plan.key, "/v", plan.value, "/t", "REG_SZ", "/d", plan.data, "/f"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (out.status !== 0) throw new Error(`reg add failed: ${out.stderr ?? out.error}`);
  return `${plan.key}\\${plan.value}`;
}

export function disableAutostart(plan: AutostartPlan): boolean {
  if (plan.kind === "file") {
    if (plan.activate !== undefined) spawnSync("systemctl", ["--user", "disable", plan.unit ?? "ocs-lan.service"], { stdio: "ignore" });
    try {
      unlinkSync(plan.path);
      return true;
    } catch {
      return false;
    }
  }
  const out = spawnSync("reg", ["delete", plan.key, "/v", plan.value, "/f"], { windowsHide: true, stdio: "ignore" });
  return out.status === 0;
}

/** 登录项存在且指向的正是这份计划（换了安装位置要重新 on）。 */
export function autostartState(plan: AutostartPlan): "on" | "stale" | "off" {
  if (plan.kind === "file") {
    try {
      return readFileSync(plan.path, "utf8") === plan.content ? "on" : "stale";
    } catch {
      return "off";
    }
  }
  const out = spawnSync("reg", ["query", plan.key, "/v", plan.value], { encoding: "utf8", windowsHide: true });
  if (out.status !== 0 || typeof out.stdout !== "string") return "off";
  return out.stdout.includes(plan.data) ? "on" : "stale";
}
