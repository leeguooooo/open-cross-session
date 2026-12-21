import { test, expect } from "bun:test";
import { tempDir, autoCleanupTempDirs } from "./tmp";
import { join } from "node:path";
import { writeFileSync, readFileSync } from "node:fs";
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
