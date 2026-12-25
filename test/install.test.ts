import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const INSTALLER = join(import.meta.dir, "..", "install.sh");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function executable(path: string, source: string): void {
  writeFileSync(path, source, { mode: 0o700 });
  chmodSync(path, 0o700);
}

function fixture(npxExit = 0): {
  root: string;
  curlLog: string;
  env: Record<string, string>;
  npxLog: string;
  binaryLog: string;
  installDir: string;
} {
  const root = mkdtempSync(join(tmpdir(), "ocs-install-test-"));
  roots.push(root);
  const bin = join(root, "bin");
  const installDir = join(root, "install");
  const npxLog = join(root, "npx.log");
  const binaryLog = join(root, "binary.log");
  mkdirSync(bin, { recursive: true });
  executable(join(bin, "uname"), `#!/bin/sh
if [ "\${1:-}" = "-s" ]; then echo Darwin; else echo arm64; fi
`);
  executable(join(bin, "curl"), `#!/bin/sh
out=""
head=0
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -fsSI) head=1; shift ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> "$INSTALL_TEST_CURL_LOG"
if [ "$head" = 1 ]; then
  case "$url" in
    */shikigami/releases/latest) INSTALL_TEST_LATEST_LOCATION="$SHIKI_LOCATION" ;;
  esac
  printf 'HTTP/2 302\\r\\nLocation: %s\\r\\ncontent-length: 0\\r\\n\\r\\n' "$INSTALL_TEST_LATEST_LOCATION"
  exit 0
fi
case "$out" in
  *shikigami-*.sha256) echo "\${SHIKI_CHECKSUM:-deadbeef}  archive" > "$out" ;;
  *.sha256) printf '%s\\n' 'deadbeef  archive' > "$out" ;;
  *) printf '%s\\n' 'archive' > "$out" ;;
esac
`);
  executable(join(bin, "shasum"), `#!/bin/sh
printf '%s\\n' 'deadbeef  archive'
`);
  executable(join(bin, "codesign"), `#!/bin/sh
exit "\${SHIKI_SIGNATURE_EXIT:-0}"
`);
  executable(join(bin, "tar"), `#!/bin/sh
archive="$2"
dest=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-C" ]; then dest="$2"; shift 2; else shift; fi
done
case "$archive" in
  *shikigami-*.tar.gz)
    cat > "$dest/shikigami" <<'MOCK'
#!/bin/sh
case "$*" in
  --version) echo "shikigami $SHIKI_BINARY_VERSION" ;;
  "lark migrate --json") test "$("$SHIKIGAMI_LEGACY_OCS" version)" = legacy || exit 8
    echo "$OCS_HOME" >> "$INSTALL_TEST_BINARY_LOG" ;;
  "lark _refresh") exit 0 ;;
  *) exit 7 ;;
esac
MOCK
    chmod +x "$dest/shikigami"
    exit 0 ;;
esac
printf '%s\\n' '#!/bin/sh' \\
  'case "$1" in' \\
  '  help) exit 0 ;;' \\
  '  version) echo "ocs \${TEST_BINARY_VERSION:-0.4.2}" ;;' \\
  '  skill) if [ "$2" = targets ]; then' \\
  '      [ -z "\${INSTALL_TEST_OLD_BINARY:-}" ] || exit 1' \\
  '      if [ "\${3:-}" = --for ]; then echo "$4" | tr , "\\n"; else printf "%s\\n" \${INSTALL_TEST_TARGETS-claude codex pi opencode grok}; fi; exit 0; fi' \\
  '    echo "$*" >> "$INSTALL_TEST_BINARY_LOG" ;;' \\
  'esac' > "$dest/ocs"
chmod +x "$dest/ocs"
`);
  executable(join(bin, "npx"), `#!/bin/sh
printf '%s\\n' "$*" > "$INSTALL_TEST_NPX_LOG"
exit "\${INSTALL_TEST_NPX_EXIT:-0}"
`);
  return {
    root,
    curlLog: join(root, "curl.log"),
    npxLog,
    binaryLog,
    installDir,
    env: {
      ...process.env,
      HOME: root, OCS_HOME: join(root, "custom state"), OCS_MIGRATE_LARK: "1",
      PATH: `${bin}:/usr/bin:/bin`,
      OCS_INSTALL_DIR: installDir,
      OCS_INSTALL_SKILLS: "1",
      OCS_SKILLS_CLI_VERSION: "1.5.23",
      INSTALL_TEST_NPX_LOG: npxLog,
      INSTALL_TEST_BINARY_LOG: binaryLog,
      INSTALL_TEST_NPX_EXIT: String(npxExit),
      INSTALL_TEST_CURL_LOG: join(root, "curl.log"),
      INSTALL_TEST_LATEST_LOCATION: "https://github.com/leeguooooo/open-cross-session/releases/tag/v0.4.2",
    } as Record<string, string>,
  };
}

async function run(env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["/bin/sh", INSTALLER], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  return { code: proc.exitCode ?? -1, stdout, stderr };
}

describe("curl installer skill setup", () => {
  test("pins skills add to the downloaded ocs version and targets Claude, Codex, Pi, and OpenCode", async () => {
    const f = fixture();
    const result = await run(f.env);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(existsSync(join(f.installDir, "ocs"))).toBe(true);
    expect(readFileSync(f.npxLog, "utf8").trim()).toBe(
      "-y skills@1.5.23 add https://github.com/leeguooooo/open-cross-session/tree/v0.4.2/skills/ocs " +
        "--skill ocs --global --agent claude-code --agent codex --agent pi --agent opencode --yes",
    );
    expect(readFileSync(f.binaryLog, "utf8").trim()).toBe("skill install");
    expect(result.stdout).toContain("skill registered via skills CLI (source: v0.4.2)");
  });

  test("skills CLI failure keeps the binary install and runs the embedded fallback", async () => {
    const f = fixture(1);
    const result = await run(f.env);
    expect(result.code).toBe(0);
    expect(existsSync(join(f.installDir, "ocs"))).toBe(true);
    expect(readFileSync(f.binaryLog, "utf8").trim()).toBe("skill install");
    expect(result.stderr).toContain("skills CLI failed; using the embedded skill installer");
  });

  test("#152: the skills CLI gets only the tools found here", async () => {
    const f = fixture();
    f.env.INSTALL_TEST_TARGETS = "codex grok";
    const result = await run(f.env);
    expect(result.code).toBe(0);
    expect(readFileSync(f.npxLog, "utf8")).toContain("--global --agent codex --yes");
    expect(readFileSync(f.binaryLog, "utf8").trim()).toBe("skill install");
  });

  test("#152: no tool found: the binary is installed and the skills CLI is not run", async () => {
    const f = fixture();
    f.env.INSTALL_TEST_TARGETS = "";
    const result = await run(f.env);
    expect(result.code).toBe(0);
    expect(existsSync(join(f.installDir, "ocs"))).toBe(true);
    expect(existsSync(f.npxLog)).toBe(false);
  });

  test("#152: OCS_SKILL_TARGETS names the tools", async () => {
    const f = fixture();
    f.env.OCS_SKILL_TARGETS = "pi,opencode";
    const result = await run(f.env);
    expect(result.code).toBe(0);
    expect(readFileSync(f.npxLog, "utf8")).toContain("--global --agent pi --agent opencode --yes");
    expect(readFileSync(f.binaryLog, "utf8").trim()).toBe("skill install --for pi,opencode");
  });

  test("#152: a pinned older release without \"skill targets\" keeps its own behaviour", async () => {
    const f = fixture();
    f.env.INSTALL_TEST_OLD_BINARY = "1";
    f.env.OCS_SKILL_TARGETS = "pi";
    const result = await run(f.env);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("OCS_SKILL_TARGETS=pi is not usable");
    expect(readFileSync(f.npxLog, "utf8")).toContain("--agent claude-code --agent codex --agent pi --agent opencode --yes");
    expect(readFileSync(f.binaryLog, "utf8").trim()).toBe("skill install");
  });

  test("OCS_INSTALL_SKILLS=0 installs only the binary", async () => {
    const f = fixture();
    f.env.OCS_INSTALL_SKILLS = "0";
    const result = await run(f.env);
    expect(result.code).toBe(0);
    expect(existsSync(join(f.installDir, "ocs"))).toBe(true);
    expect(existsSync(f.npxLog)).toBe(false);
    expect(existsSync(f.binaryLog)).toBe(false);
    expect(result.stdout).toContain("skill installation skipped (OCS_INSTALL_SKILLS=0)");
  });
});

describe("curl installer release pinning", () => {
  const DL = "https://github.com/leeguooooo/open-cross-session/releases/download";

  test("resolves the latest tag once, then fetches archive and checksum from that tag", async () => {
    const f = fixture();
    f.env.OCS_INSTALL_SKILLS = "0";
    const result = await run(f.env);
    expect(result.code).toBe(0);
    expect(readFileSync(f.curlLog, "utf8").trim().split("\n")).toEqual([
      "https://github.com/leeguooooo/open-cross-session/releases/latest",
      `${DL}/v0.4.2/ocs-darwin-arm64.tar.gz`,
      `${DL}/v0.4.2/ocs-darwin-arm64.tar.gz.sha256`,
    ]);
  });

  test("OCS_VERSION pins the release without asking for latest", async () => {
    const f = fixture();
    f.env.OCS_INSTALL_SKILLS = "0";
    f.env.OCS_VERSION = "0.4.2";
    expect((await run(f.env)).code).toBe(0);
    expect(readFileSync(f.curlLog, "utf8").trim().split("\n")).toEqual([
      `${DL}/v0.4.2/ocs-darwin-arm64.tar.gz`,
      `${DL}/v0.4.2/ocs-darwin-arm64.tar.gz.sha256`,
    ]);
  });

  test("a redirect to another project or a non-version tag fails before downloading", async () => {
    for (const location of [
      "https://github.com/someone-else/open-cross-session/releases/tag/v0.4.2",
      "https://github.com/leeguooooo/open-cross-session/releases/tag/v0.4.2-rc.1",
      "",
    ]) {
      const f = fixture();
      f.env.INSTALL_TEST_LATEST_LOCATION = location;
      const result = await run(f.env);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("could not determine the ocs release to install");
      expect(readFileSync(f.curlLog, "utf8").trim().split("\n")).toHaveLength(1);
      expect(existsSync(join(f.installDir, "ocs"))).toBe(false);
    }
  });

  test("a binary whose version differs from the pinned tag is not installed", async () => {
    const f = fixture();
    f.env.OCS_VERSION = "0.4.3";
    const result = await run(f.env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("downloaded binary reports version 0.4.2, expected 0.4.3");
    expect(existsSync(join(f.installDir, "ocs"))).toBe(false);
  });
});

describe("automatic Shikigami migration", () => {
  function legacy() {
    const f = fixture();
    f.env.TEST_BINARY_VERSION = f.env.OCS_VERSION = "0.9.45";
    f.env.SHIKI_LOCATION = "https://github.com/leeguooooo/shikigami/releases/tag/v5.11.3";
    f.env.SHIKI_BINARY_VERSION = "5.11.3";
    f.env.OCS_INSTALL_SKILLS = "0";
    mkdirSync(f.installDir, { recursive: true });
    const old = join(f.installDir, "ocs");
    executable(old, "#!/bin/sh\necho legacy\n");
    return { ...f, old };
  }

  test("an upgrade without Lark state makes no companion request", async () => {
    const f = legacy();
    expect((await run(f.env)).code).toBe(0);
    expect(readFileSync(f.curlLog, "utf8")).not.toContain("shikigami");
  }, 30000);

  const shiki = "https://github.com/leeguooooo/shikigami/releases";
  function withState() {
    const f = legacy();
    mkdirSync(join(f.env.OCS_HOME!, "lark"), { recursive: true });
    writeFileSync(join(f.env.OCS_HOME!, "lark/state.json"), "untouched");
    return f;
  }

  for (const version of [null, "5.9.9", "5.11.3", "5.12.0", "6.0.0"]) {
    test("resolves the current stable companion once, installed=" + version, async () => {
      const f = withState();
      const companion = join(f.installDir, "shikigami");
      if (version) executable(companion, `#!/bin/sh
if [ "$1" = --version ]; then echo 'shikigami ${version}'; exit 0; fi
echo "$OCS_HOME" >> "$INSTALL_TEST_BINARY_LOG"
`);
      const result = await run(f.env);
      expect(result.code).toBe(0);
      const install = !version || version === "5.9.9";
      const url = shiki + "/download/v5.11.3/shikigami-darwin-arm64.tar.gz";
      const requests = readFileSync(f.curlLog, "utf8").trim().split("\n").filter(x => x.startsWith(shiki));
      expect(requests).toEqual([shiki + "/latest", ...(install ? [url, url + ".sha256"] : [])]);
      expect(readFileSync(f.binaryLog, "utf8").trim()).toBe(f.env.OCS_HOME!);
      if (install) expect(existsSync(join(f.installDir, "shiki"))).toBeTrue();
      else expect(readFileSync(companion, "utf8")).toContain("shikigami " + version);
    }, 30000);
  }

  for (const [reason, key, value] of [
    ["prerelease", "SHIKI_LOCATION", shiki + "/tag/v8.0.0-rc.1"],
    ["wrong repository", "SHIKI_LOCATION", "https://github.com/example/shikigami/releases/tag/v9.0.0"],
    ["missing redirect", "SHIKI_LOCATION", ""],
    ["bad checksum", "SHIKI_CHECKSUM", "bad"],
    ["bad signature", "SHIKI_SIGNATURE_EXIT", "1"],
    ["wrong binary", "SHIKI_BINARY_VERSION", "5.10.0"],
  ] as const) {
    test("preserves both binaries on " + reason, async () => {
      const f = withState();
      f.env[key] = value;
      const companion = join(f.installDir, "shikigami");
      const old = "#!/bin/sh\necho shikigami 1.0.0\n";
      executable(companion, old);
      expect((await run(f.env)).code).toBe(1);
      expect(readFileSync(companion, "utf8")).toBe(old);
      expect(readFileSync(f.old, "utf8")).toContain("echo legacy");
      expect(readFileSync(join(f.env.OCS_HOME!, "lark/state.json"), "utf8")).toBe("untouched");
    }, 30000);
  }

  test("opt-out skips companion lookup even with Lark state", async () => {
    const f = withState();
    f.env.OCS_MIGRATE_LARK = "0";
    expect((await run(f.env)).code).toBe(0);
    expect(readFileSync(f.curlLog, "utf8")).not.toContain("shikigami");
  }, 30000);

  for (const ok of [true,false]) {
    test("migration runs against the original CLI before swapping, success="+ok, async () => {
      const f=legacy();
      mkdirSync(join(f.env.OCS_HOME!,"lark"),{recursive:true});
      writeFileSync(join(f.env.OCS_HOME!,"lark/state.json"),"untouched");
      executable(join(f.installDir,"shikigami"),`#!/bin/sh
if [ "$1" = --version ]; then echo 'shikigami 5.11.3'; exit 0; fi
test "$*" = "lark migrate --json" || exit 7
test "$("$SHIKIGAMI_LEGACY_OCS" version)" = legacy || exit 8
echo "$OCS_HOME" >> "$INSTALL_TEST_BINARY_LOG"
exit ${ok ? 0 : 1}
`);
      const result=await run(f.env);
      expect(result.code).toBe(ok?0:1);
      expect(readFileSync(f.binaryLog,"utf8").trim()).toBe(f.env.OCS_HOME!);
      expect(readFileSync(f.old,"utf8").includes("echo legacy")).toBe(!ok);
      expect(readFileSync(join(f.env.OCS_HOME!,"lark/state.json"),"utf8")).toBe("untouched");
    },30000);
  }
});
