// Windows Codex liveness (#108): Restart Manager holders + Toolhelp process table.
// The decisions run on every OS through an injected API; the last block runs the real
// rstrtmgr / kernel32 calls and is skipped off Windows.
// Mutation self-check: in codex-queue.ts isCodexRolloutHolder, change `if (node.owned === false) return false;`
// to `if (false) ...`. The cases marked "mutation" must fail (another user's codex.exe would count as live).
import { describe, expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type WindowsCodexApi,
  type WindowsProcess,
  windowsExecutableName,
  windowsProcessTable,
  windowsRolloutHolders,
} from "../src/codex-holders-win.ts";
import { codexHosts, isCodexRolloutHolder } from "../src/codex-queue.ts";

const INSTALL = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.2433.0_x64__2p2nqsd0c76g0";

function proc(pid: number, ppid: number, image: string, extra: Partial<WindowsProcess> = {}): WindowsProcess {
  return { pid, ppid, image, owned: true, created: null, desktop: false, ...extra };
}

/** Shape read on a real machine on 2026-12-11: Desktop's codex.exe under ChatGPT.exe holds the open task's rollout. */
const MACHINE: WindowsProcess[] = [
  proc(4, 0, "System", { owned: false }),
  proc(900, 4, "C:\\Windows\\explorer.exe"),
  proc(45732, 900, `${INSTALL}\\app\\ChatGPT.exe`, { desktop: true }),
  proc(45232, 45732, `${INSTALL}\\app\\resources\\codex.exe`, { desktop: true }),
  proc(5000, 900, "C:\\Users\\me\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe"),
  proc(6000, 900, "C:\\tools\\codex-issue-runner.exe"),
  proc(7000, 4, "C:\\Users\\other\\bin\\codex.exe", { owned: false }),
  proc(8000, 900, "C:\\Windows\\System32\\SearchProtocolHost.exe"),
];

function fakeApi(files: Record<string, number[]>, processes: WindowsProcess[] | null = MACHINE) {
  const calls: string[][] = [];
  const api: WindowsCodexApi = {
    processes: () => processes,
    holders(paths) {
      calls.push([...paths]);
      const pids = new Set<number>();
      for (const path of paths) for (const pid of files[path] ?? []) pids.add(pid);
      return [...pids];
    },
  };
  return { api, calls };
}

describe("windowsExecutableName", () => {
  test("compares like a POSIX basename: lower case, no .exe, either separator", () => {
    expect(windowsExecutableName("C:\\X\\Codex.EXE")).toBe("codex");
    expect(windowsExecutableName("C:/X/codex-cxs.exe")).toBe("codex-cxs");
    expect(windowsExecutableName("codex-issue-runner.exe")).toBe("codex-issue-runner");
    expect(windowsExecutableName("System")).toBe("system");
  });
});

describe("windowsProcessTable", () => {
  test("maps the snapshot to PsEntry with Windows-only facts", () => {
    const table = windowsProcessTable(fakeApi({}).api);
    expect(table.get(45232)).toEqual({
      ppid: 45732, tty: "??", comm: `${INSTALL}\\app\\resources\\codex.exe`, name: "codex", owned: true, desktop: true,
    });
    expect(table.get(7000)?.owned).toBe(false);
  });

  test("drops a parent link to a process created after its child (reused pid)", () => {
    const table = windowsProcessTable(fakeApi({}, [
      proc(300, 0, `${INSTALL}\\app\\ChatGPT.exe`, { desktop: true, created: 50n }),
      proc(200, 300, "C:\\bin\\tool.exe", { created: 10n }),
      proc(400, 300, "C:\\bin\\child.exe", { created: 60n }),
    ]).api);
    expect(table.get(200)?.ppid).toBe(0);
    expect(table.get(400)?.ppid).toBe(300);
    expect(codexHosts([200], process.env, table).get(200)?.app).toBeNull();
  });

  test("a failed or throwing snapshot is an empty table (no evidence)", () => {
    expect(windowsProcessTable(fakeApi({}, null).api).size).toBe(0);
    const throwing: WindowsCodexApi = { processes: () => { throw new Error("ffi"); }, holders: () => [] };
    expect(windowsProcessTable(throwing).size).toBe(0);
  });
});

describe("isCodexRolloutHolder / codexHosts with Windows entries", () => {
  const table = windowsProcessTable(fakeApi({}).api);

  test("Desktop's codex.exe and a standalone codex.exe running as us are holders", () => {
    expect(isCodexRolloutHolder(45232, table)).toBe(true);
    expect(isCodexRolloutHolder(5000, table)).toBe(true);
    expect(isCodexRolloutHolder(45732, table)).toBe(true); // ChatGPT Desktop itself, by package identity
  });

  test("indexers and look-alike names are not (#35)", () => {
    expect(isCodexRolloutHolder(6000, table)).toBe(false);
    expect(isCodexRolloutHolder(8000, table)).toBe(false);
    expect(isCodexRolloutHolder(999_999, table)).toBe(false);
  });

  test("mutation: another user's codex.exe is never our session", () => {
    expect(isCodexRolloutHolder(7000, table)).toBe(false);
  });

  test("Desktop-hosted tasks are reported as ChatGPT, terminals have no tty", () => {
    const hosts = codexHosts([45232, 5000], process.env, table);
    expect(hosts.get(45232)).toEqual({ tty: null, app: "ChatGPT" });
    expect(hosts.get(5000)).toEqual({ tty: null, app: null });
  });
});

describe("windowsRolloutHolders", () => {
  const files = Array.from({ length: 40 }, (_, index) => `C:\\h\\.codex\\sessions\\rollout-${index}.jsonl`);

  test("bisects down to the held files only", () => {
    const { api, calls } = fakeApi({ [files[3]!]: [45232], [files[30]!]: [5000, 8000] });
    const probe = windowsRolloutHolders(files, undefined, api);
    expect(probe.failure).toBeNull();
    expect([...probe.holders.entries()]).toEqual([[files[3]!, [45232]], [files[30]!, [5000, 8000]]]);
    // 2 live files among 40: at most 1 + 2·k·⌈log2 n⌉ queries, not one per file.
    expect(calls.length).toBeLessThanOrEqual(1 + 2 * 2 * Math.ceil(Math.log2(files.length)));
    expect(calls.length).toBeLessThan(files.length);
  });

  test("with accept, batches held only by rejected processes are not split", () => {
    const table = windowsProcessTable(fakeApi({}).api);
    const { api, calls } = fakeApi({ [files[5]!]: [8000], [files[6]!]: [6000], [files[20]!]: [45232] });
    const probe = windowsRolloutHolders(files, (pid) => isCodexRolloutHolder(pid, table), api);
    expect([...probe.holders.keys()]).toEqual([files[20]!]);
    expect(calls.some((paths) => paths.length === 1 && paths[0] === files[5])).toBe(false);
  });

  test("a failed query is reported and yields no holders for that batch (fail closed)", () => {
    const api: WindowsCodexApi = { processes: () => MACHINE, holders: () => null };
    const probe = windowsRolloutHolders(files, undefined, api);
    expect(probe.holders.size).toBe(0);
    expect(probe.failure).not.toBeNull();
  });

  test("large histories are registered in bounded batches", () => {
    const many = Array.from({ length: 600 }, (_, index) => `C:\\r\\${index}.jsonl`);
    const { api, calls } = fakeApi({});
    windowsRolloutHolders(many, undefined, api);
    expect(calls.map((paths) => paths.length)).toEqual([256, 256, 88]);
  });
});

describe.skipIf(process.platform !== "win32")("native Windows calls", () => {
  test("the snapshot sees this process as ours", () => {
    const table = windowsProcessTable();
    const self = table.get(process.pid);
    expect(self?.owned).toBe(true);
    expect(self?.comm).toMatch(/^[a-z]:\\/i);
  });

  test("Restart Manager reports the process holding a file, and nobody after it is closed", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocs-holders-"));
    const file = join(dir, "rollout-test.jsonl");
    writeFileSync(file, "{}\n");
    const other = join(dir, "rollout-idle.jsonl");
    writeFileSync(other, "{}\n");
    const fd = openSync(file, "r");
    try {
      const held = windowsRolloutHolders([file, other]);
      expect(held.failure).toBeNull();
      expect(held.holders.get(file)).toContain(process.pid);
      expect(held.holders.has(other)).toBe(false);
    } finally {
      closeSync(fd);
    }
    const released = windowsRolloutHolders([file, other]);
    expect(released.failure).toBeNull();
    expect(released.holders.size).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });
});
