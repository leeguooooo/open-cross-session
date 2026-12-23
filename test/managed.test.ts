import { test, expect } from "bun:test";
import { tempDir, autoCleanupTempDirs } from "./tmp";
import { join } from "node:path";
import { existsSync, writeFileSync, readFileSync } from "node:fs";
autoCleanupTempDirs();
test.skipIf(process.platform === "win32")(
  "managed run claims once, resumes once and cancels its process group",
  async () => {
    const dir = tempDir("managed-");
    writeFileSync(
      join(dir, "codex"),
      `#!/bin/sh
echo run >> count
case "$*" in *sleep*) sleep 60;; esac
echo '{"type":"thread.started","thread_id":"11111111-1111-1111-1111-111111111111"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}'
`,
      { mode: 0o700 },
    );
    const run = (...args: string[]) => {
      const r = Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args],
        {
          env: {
            ...process.env,
            OCS_HOME: dir,
            PATH: dir + ":" + process.env.PATH,
          },
        },
      );
      if (r.exitCode) throw Error(r.stderr.toString());
      return JSON.parse(r.stdout.toString());
    };
    const until = async (id: string, state: string) => {
      for (let n = 0; n < 30; n++) {
        await Bun.sleep(80);
        const r = run("result", id);
        if (r.state === state) return r;
      }
      throw Error(state);
    };
    const start = ["spawn", dir, "--run-id", "one", "--", "hello"];
    run(...start);
    run(...start);
    expect((await until("one", "ended")).reply).toBe("ok");
    expect(() => run(...start, "changed")).toThrow();
    expect(readFileSync(join(dir, "count"), "utf8")).toBe("run\n");
    run("resume", "one", "--run-id", "two", "--", "sleep");
    await until("two", "running");
    expect(run("cancel", "two")).toMatchObject({
      state: "cancelled",
      residual: false,
    });
  },
  20000,
);
test.skipIf(process.platform === "win32")(
  "watch-run can attach, pause, return to background and cancel without launching a second process",
  async () => {
    const dir = tempDir("managed-watch-");
    writeFileSync(join(dir, "pi"), "#!/bin/sh\necho run >> count\nsleep 45\n", {
      mode: 0o700,
    });
    const argv = [process.execPath, join(import.meta.dir, "../src/cli.ts")],
      env = {
        ...process.env,
        PATH: dir + ":" + process.env.PATH,
        OCS_HOME: dir,
      };
    const run = (...args: string[]) =>
      JSON.parse(Bun.spawnSync([...argv, ...args], { env }).stdout.toString());
    run("spawn", dir, "--host", "pi", "--run-id", "watch", "--", "test");
    const watch = Bun.spawn([...argv, "watch-run", "watch"], {
      env,
      stdin: "pipe",
      stdout: "pipe",
    });
    const wait = async (field: string, expected: any) => {
      for (let i = 0; i < 25; i++) {
        await Bun.sleep(100);
        const r = run("status", "watch");
        if (r[field] === expected) return r;
      }
      throw Error("timeout " + field);
    };
    try {
      await wait("attended", true);
      const first = await wait("state", "running");
      // "running" is recorded at spawn; the script may not have written yet.
      for (let i = 0; i < 50 && !existsSync(join(dir, "count")); i++)
        await Bun.sleep(100);
      watch.stdin.write("pause\n");
      watch.stdin.flush();
      await wait("pauseRequested", true);
      run("background", "watch");
      const last = await wait("attended", false);
      expect(last.pauseRequested).toBeFalse();
      expect(last.pid).toBe(first.pid);
      expect(readFileSync(join(dir, "count"), "utf8")).toBe("run\n");
    } finally {
      watch.stdin.end();
      expect(run("cancel", "watch").residual).toBeFalse();
      await watch.exited;
    }
  },
  15000,
);
test.skipIf(process.platform === "win32")(
  "a Codex answer can be read before the process exits; only an ended run can be resumed",
  async () => {
    const dir = tempDir("managed-early-");
    writeFileSync(
      join(dir, "codex"),
      `#!/bin/sh
echo '{"type":"thread.started","thread_id":"11111111-1111-1111-1111-111111111111"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"first"}}'
while [ ! -e next ]; do sleep 0.05; done
echo '{"type":"item.completed","item":{"type":"agent_message","text":"final"}}'
echo '{"type":"turn.completed"}'
while [ ! -e leave ]; do sleep 0.05; done
`,
      { mode: 0o700 },
    );
    const ocs = (...args: string[]) =>
      Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], {
        env: { ...process.env, OCS_HOME: dir, PATH: dir + ":" + process.env.PATH },
      });
    const result = () => JSON.parse(ocs("result", "one").stdout.toString());
    const until = async (ok: (r: any) => boolean) => {
      for (let n = 0; n < 60; n++) {
        const r = result();
        if (ok(r)) return r;
        await Bun.sleep(80);
      }
      throw Error("timeout " + JSON.stringify(result()));
    };
    ocs("spawn", dir, "--run-id", "one", "--", "hello");
    await until((r) => r.state === "running");
    await Bun.sleep(300);
    expect(result().reply).toBeNull(); // a message on the way is not the answer
    writeFileSync(join(dir, "next"), "");
    expect(await until((r) => r.reply !== null)).toMatchObject({ state: "running", reply: "final", code: null, residual: true });
    expect(ocs("resume", "one", "--run-id", "two", "--", "more").exitCode).not.toBe(0);
    writeFileSync(join(dir, "leave"), "");
    expect(await until((r) => r.state === "ended")).toMatchObject({ reply: "final", code: 0, residual: false });
  },
  20000,
);
