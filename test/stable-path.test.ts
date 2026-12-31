import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stablePath } from "../src/idle.ts";

test("a Homebrew install is named by the link that outlives its version", () => {
  const prefix = mkdtempSync(join(tmpdir(), "brew-path-"));
  try {
    const keg = join(prefix, "Cellar", "ocs", "1.2.3", "libexec");
    mkdirSync(keg, { recursive: true });
    mkdirSync(join(prefix, "opt"));
    writeFileSync(join(keg, "ocs"), "");
    // Without the link, the real path is the only one that works.
    expect(stablePath(join(keg, "ocs"))).toBe(join(keg, "ocs"));
    symlinkSync("../Cellar/ocs/1.2.3", join(prefix, "opt", "ocs"));
    expect(stablePath(join(keg, "ocs"))).toBe(join(prefix, "opt", "ocs", "libexec", "ocs"));
    expect(stablePath("/Users/me/.local/bin/ocs")).toBe("/Users/me/.local/bin/ocs");
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});
