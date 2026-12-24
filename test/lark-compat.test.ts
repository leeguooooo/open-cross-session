import { expect, test } from "bun:test";
import { isReservedOcsName } from "../src/names.ts";
test("lark is a reserved address", () => {
  expect(isReservedOcsName("lark")).toBe(true);
  expect(isReservedOcsName("Lark")).toBe(true);
});

import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { tempDir, autoCleanupTempDirs } from "./tmp";
autoCleanupTempDirs();
test.skipIf(process.platform === "win32")(
  "legacy lark calls keep arguments, home, stdout and exit status with a minimal PATH",
  () => {
    const home = tempDir("shiki-forward-");
    const dir = join(home, ".local", "bin");
    require("node:fs").mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "shikigami"),
      '#!/bin/sh\nprintf "%s\\n" "$OCS_HOME" "$@"\nexit 3\n',
      { mode: 0o700 },
    );
    const args = [
      "lark",
      "party",
      "send",
      "oc_demo",
      "--",
      "--flag $(echo example) $HOME 'text'",
    ];
    const child = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args],
      {
        env: {
          HOME: home,
          OCS_HOME: home,
          PATH: "/usr/bin:/bin",
          OCS_NO_UPDATE_CHECK: "1",
        },
      },
    );
    expect(child.exitCode).toBe(3);
    expect(child.stdout.toString()).toBe([home, ...args, ""].join("\n"));
    expect(child.stderr.toString()).toContain("shikigami lark");
  },
);

test("reject as-is before invoking even a legacy forwarding target", () => {
  for (const flag of ["--as-is", "--as-is=true"]) {
    const child = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "../src/cli.ts"), "lark", "party", "send", "oc_demo", flag, "--", "example"],
      {env: { HOME: tempDir("reject-as-is-"), PATH: "", OCS_NO_UPDATE_CHECK: "1" }},
    );
    expect(child.exitCode).toBe(4);
    expect(child.stderr.toString()).toContain("--as-is is disabled");
  }
});

test.skipIf(process.platform === "win32")("legacy Lark users see version and migration hints without breaking JSON", () => {
  const home = tempDir("lark-update-");
  const { mkdirSync } = require("node:fs") as typeof import("node:fs");
  const bin = join(home, ".local", "bin");
  const cache = join(home, "cache", "ocs");
  mkdirSync(bin, { recursive: true });
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "update-check.json"), JSON.stringify({checked_at: Math.floor(Date.now()/1000), latest: "99.0.0"}));
  writeFileSync(join(bin, "shikigami"), "#!/bin/sh\necho '[]'\n", {mode:0o700});
  for (const lang of ["en","zh"]) {
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir,"../src/cli.ts"), "lark","list","--json"], {
      env: { HOME: home, OCS_HOME: home, PATH: bin, OCS_LANG: lang, XDG_CACHE_HOME: join(home,"cache"), CI:"", OCS_NO_UPDATE_CHECK:"", USE_NO_UPDATE_CHECK:"", OCS_UPGRADE_CHECK:"1" },
    });
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual([]);
    expect(child.stderr.toString()).toContain("Upgrade: ocs upgrade");
    expect(child.stderr.toString()).toContain("shikigami lark status");
    expect(child.stderr.toString()).toContain(lang==="zh"?"式神":"Shikigami");
  }
});

test.skipIf(process.platform === "win32")("investigation forwards the local scope and never rewrites the record", () => {
  const home = tempDir("case-forward-");
  writeFileSync(join(home,"shikigami"), '#!/bin/sh\nprintf "%s\\n" "$OCS_HOME" "$@"\n/bin/cat\n', {mode:0o700});
  const args=["lark","investigation","oc_local","put","report"];
  const input='{"base":0}';
  const result=Bun.spawnSync([process.execPath,join(import.meta.dir,"../src/cli.ts"),...args],{
    env:{HOME:home, OCS_HOME:home, PATH:home},stdin:Buffer.from(input)
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe([home,...args,input].join("\n"));
});
