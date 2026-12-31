// `ocs who` 会被常驻进程反复调用，它的 CPU 几乎全在子进程上。这里守住全机扫描的次数。
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { autoCleanupTempDirs, tempDir } from "./tmp";
autoCleanupTempDirs();

test.skipIf(process.platform === "win32")("ps 中途被杀：半张进程表不算数", () => {
  const bin = tempDir("ocs-half-ps-");
  writeFileSync(join(bin, "ps"), '#!/bin/sh\necho "  1 0 ?? /sbin/launchd"\nkill -9 $$\n');
  chmodSync(join(bin, "ps"), 0o755);
  const child = Bun.spawnSync([process.execPath, "-e", `import { psTable } from ${JSON.stringify(join(import.meta.dir, "../src/codex-queue.ts"))}; console.log(psTable().size)`],
    { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  expect(child.stdout.toString().trim()).toBe("0");
});

test.skipIf(process.platform === "win32")("who 只取一次全机进程表；没有 agy 进程时不跑 lsof 找窗口", async () => {
  const home = tempDir("ocs-who-cost-"), bin = join(home, "bin"), log = join(home, "calls");
  const agy = join(home, ".gemini", "antigravity-cli");
  mkdirSync(bin); mkdirSync(join(agy, "presence"), { recursive: true }); mkdirSync(join(agy, "brain"));
  for (const [name, out] of [["ps", "  1 0 ?? /sbin/launchd"], ["lsof", ""]] as const) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\necho "${out}"\n`);
    chmodSync(join(bin, name), 0o755);
    // macOS 首次执行新脚本要先扫描，机器忙时会超过 ps 的超时，脚本没跑就被杀。先空跑一次，不算进次数。
    expect(Bun.spawnSync([join(bin, name)]).exitCode).toBe(0);
  }
  rmSync(log);
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "who", "--json"], {
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, OCS_HOME: join(home, "ocs"), CODEX_HOME: join(home, "codex"), OCS_NO_UPDATE_CHECK: "1" },
    cwd: home, stdout: "pipe", stderr: "pipe",
  });
  expect(JSON.parse(await new Response(child.stdout).text()).entries).toEqual([]);
  expect(await child.exited).toBe(0);
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  expect(calls.filter((call) => call.startsWith("ps -A"))).toHaveLength(1);
  expect(calls.filter((call) => call.startsWith("lsof"))).toEqual([]);
});
