import { expect, test } from "bun:test";
import { join } from "node:path";
const cli = join(import.meta.dir, "..", "src", "cli.ts");
function usage(lang: string, ...args: string[]) {
  const r = Bun.spawnSync([process.execPath, cli, ...args], {
    env: { ...process.env, OCS_LANG: lang, OCS_NO_UPDATE_CHECK: "1" },
  });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString();
}
for (const lang of ["en", "zh"]) {
  test("both help forms show only spawn usage in " + lang, () => {
    const output = usage(lang,"spawn","--help");
    expect(output).toEqual(usage(lang,"help","spawn"));
    expect(output).toContain("ocs spawn");
    expect(output).toContain("--run-id");
    expect(output).not.toContain("ocs inbox");
  });
}
test("help is side-effect free for delegated commands",()=>{
  expect(usage("en","lark","--help")).toContain("shikigami lark");
  expect(usage("en","help","resume")).toContain("ocs resume");
});
