/**
 * Windows liveness evidence for Codex rollouts (#108): the Windows twin of `ps` + `lsof`.
 *
 * Since ChatGPT Desktop 26.1120 nothing serves `\\.\pipe\codex-ipc` any more (the macOS twin is
 * #96), so `codex queue` is the only way into a Desktop task. `codex queue` writes to the thread
 * store whether or not anyone reads it (codex-queue.ts, iron rule 10), so ocs must first prove that a
 * live codex process holds the thread's rollout open. On macOS / Linux that proof is `lsof`.
 * Windows has a documented, admin-free API for the same question, the Restart Manager
 * (rstrtmgr.dll): register files, then ask which processes have them open.
 *
 * `ps` becomes a Toolhelp process snapshot, plus each process's full image path, owner SID,
 * creation time and ChatGPT Desktop package identity. These are the calls the Desktop pipe check
 * already makes (codex-ipc-win.ts).
 *
 * Fail closed, like the POSIX probes: a query that fails is reported as a failure and yields no
 * holders. Nothing here ever turns "could not tell" into "live".
 */
import { dlopen, ptr } from "bun:ffi";
import { CODEX_DESKTOP_PACKAGE_FAMILY } from "./codex-ipc-win.ts";
import type { PsEntry } from "./codex-queue.ts";

/** One process as the Windows snapshot sees it. */
export interface WindowsProcess {
  pid: number;
  ppid: number;
  /** Full image path; the bare exe name when the process cannot be opened. */
  image: string;
  /** Runs as the current user. false also when its token cannot be read. */
  owned: boolean;
  /** FILETIME of process creation; null when unreadable. */
  created: bigint | null;
  /** ChatGPT Desktop: package family `OpenAI.Codex_…` and image inside that package's install directory. */
  desktop: boolean;
}

export interface WindowsCodexApi {
  /** All processes; null when the snapshot itself failed. */
  processes(): WindowsProcess[] | null;
  /** Union of the pids holding any of these files open; null when the query failed. */
  holders(paths: readonly string[]): number[] | null;
}

/** Lower-case exe name without `.exe`, so it compares like a POSIX basename. */
export function windowsExecutableName(image: string): string {
  return (image.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.exe$/, "");
}

/**
 * The process table in the shape codex-queue.ts walks (`PsEntry`).
 *
 * Windows never re-parents orphans: `ppid` can name a parent that exited long ago, and that pid
 * may have been reused by an unrelated process. A parent created after its child cannot be the
 * real parent, so the link is dropped (ppid 0). Walking ancestors through a reused pid would
 * otherwise invent a host (for example "under ChatGPT Desktop").
 */
export function windowsProcessTable(api: WindowsCodexApi = nativeWindowsCodexApi()): Map<number, PsEntry> {
  const table = new Map<number, PsEntry>();
  let processes: WindowsProcess[] | null;
  try {
    processes = api.processes();
  } catch {
    processes = null;
  }
  if (processes === null) return table;
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  for (const process of processes) {
    const parent = byPid.get(process.ppid);
    const stale = parent !== undefined && parent.created !== null && process.created !== null &&
      parent.created > process.created;
    table.set(process.pid, {
      ppid: stale ? 0 : process.ppid,
      tty: "??",
      comm: process.image,
      name: windowsExecutableName(process.image),
      owned: process.owned,
      desktop: process.desktop,
    });
  }
  return table;
}

/** Restart Manager sessions take a list of files; keep each registration bounded. */
const HOLDER_BATCH = 256;

export interface WindowsHolderProbe {
  /** path → pids holding it open (only pids that passed `accept`, when given). */
  holders: Map<string, number[]>;
  /** Non-null when at least one query failed: missing holders then prove nothing. */
  failure: string | null;
}

/**
 * Which processes hold each of these files open.
 *
 * The Restart Manager answers per registration, not per file, so the files are bisected: a batch
 * whose holders include no accepted pid is dropped at once, and only batches that do are split
 * down to single files. Checking the whole history with k live sessions costs about
 * 2·k·log2(n) queries instead of n. Each query takes a few milliseconds.
 */
export function windowsRolloutHolders(
  paths: readonly string[],
  accept?: (pid: number) => boolean,
  api: WindowsCodexApi = nativeWindowsCodexApi(),
): WindowsHolderProbe {
  const holders = new Map<string, number[]>();
  let failure: string | null = null;
  const walk = (group: readonly string[]): void => {
    let pids: number[] | null;
    try {
      pids = api.holders(group);
    } catch (error) {
      pids = null;
      failure ??= String(error);
    }
    if (pids === null) {
      failure ??= "Restart Manager query failed";
      return;
    }
    const wanted = accept === undefined ? pids : pids.filter(accept);
    if (wanted.length === 0) return;
    if (group.length === 1) {
      holders.set(group[0]!, [...new Set(wanted)]);
      return;
    }
    const middle = group.length >> 1;
    walk(group.slice(0, middle));
    walk(group.slice(middle));
  };
  const unique = [...new Set(paths)];
  for (let start = 0; start < unique.length; start += HOLDER_BATCH) walk(unique.slice(start, start + HOLDER_BATCH));
  return { holders, failure };
}

// ── native implementation (bun:ffi → kernel32 / advapi32 / rstrtmgr; no admin rights needed) ──

const TH32CS_SNAPPROCESS = 0x2;
const INVALID_HANDLE = 0xffffffffffffffffn;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TOKEN_QUERY = 0x0008;
const TOKEN_USER_CLASS = 1;
/** x64 TOKEN_USER = { PSID (8), DWORD attributes (+pad, 8) }; the SID body follows it. */
const TOKEN_USER_SID_OFFSET = 16;
/** x64 PROCESSENTRY32W: dwSize, cntUsage, th32ProcessID @8, heap id @16, …, ppid @32, szExeFile @44. */
const PROCESSENTRY32W_SIZE = 568;
const PE_PID = 8;
const PE_PPID = 32;
const PE_EXE = 44;
const MAX_PATH = 260;
const WIDE_CHARS = 1024;
/** RM_PROCESS_INFO: RM_UNIQUE_PROCESS (12) + WCHAR[256] + WCHAR[64] + 4 DWORDs = 668; pid at 0. */
const RM_PROCESS_INFO_SIZE = 668;
/** CCH_RM_SESSION_KEY + 1 wide chars. */
const RM_SESSION_KEY_CHARS = 33;
const ERROR_MORE_DATA = 234;

function loadLibraries() {
  const kernel32 = dlopen("kernel32.dll", {
    CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "u64" },
    Process32FirstW: { args: ["u64", "ptr"], returns: "i32" },
    Process32NextW: { args: ["u64", "ptr"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    QueryFullProcessImageNameW: { args: ["u64", "u32", "ptr", "ptr"], returns: "i32" },
    GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    GetPackageFamilyName: { args: ["u64", "ptr", "ptr"], returns: "i32" },
    GetPackageFullName: { args: ["u64", "ptr", "ptr"], returns: "i32" },
    GetPackagePathByFullName: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    GetCurrentProcess: { args: [], returns: "u64" },
  }).symbols;
  const advapi32 = dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
  }).symbols;
  const rstrtmgr = dlopen("rstrtmgr.dll", {
    RmStartSession: { args: ["ptr", "u32", "ptr"], returns: "u32" },
    RmRegisterResources: { args: ["u32", "u32", "ptr", "u32", "ptr", "u32", "ptr"], returns: "u32" },
    RmGetList: { args: ["u32", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    RmEndSession: { args: ["u32"], returns: "u32" },
  }).symbols;
  return { kernel32, advapi32, rstrtmgr };
}

type Libraries = ReturnType<typeof loadLibraries>;

function wide(text: string): Buffer {
  return Buffer.from(`${text}\0`, "utf16le");
}

function wideString(buffer: Buffer, offset: number, maxChars: number): string {
  const text = buffer.toString("utf16le", offset, offset + maxChars * 2);
  const end = text.indexOf("\0");
  return end < 0 ? text : text.slice(0, end);
}

function usableHandle(handle: bigint): boolean {
  return handle !== 0n && handle !== INVALID_HANDLE;
}

/** Binary SID → `S-1-5-21-…`; null when the bytes are not a plausible SID. */
function sidToString(bytes: Buffer, offset: number): string | null {
  if (offset < 0 || offset + 8 > bytes.length || bytes[offset] !== 1) return null;
  const count = bytes[offset + 1]!;
  if (count > 15 || offset + 8 + 4 * count > bytes.length) return null;
  const parts = [`S-1-${bytes.readUIntBE(offset + 2, 6)}`];
  for (let index = 0; index < count; index += 1) parts.push(String(bytes.readUInt32LE(offset + 8 + 4 * index)));
  return parts.join("-");
}

function processUserSid({ kernel32, advapi32 }: Libraries, process: bigint): string | null {
  const tokenOut = Buffer.alloc(8);
  if (advapi32.OpenProcessToken(process, TOKEN_QUERY, tokenOut) === 0) return null;
  const token = tokenOut.readBigUInt64LE(0);
  try {
    const info = Buffer.alloc(256);
    const length = Buffer.alloc(4);
    if (advapi32.GetTokenInformation(token, TOKEN_USER_CLASS, info, info.length, length) === 0) return null;
    return sidToString(info, TOKEN_USER_SID_OFFSET);
  } finally {
    kernel32.CloseHandle(token);
  }
}

/** Calls a `LONG fn(…, UINT32* length, PWSTR buffer)` appmodel API; null unless it succeeds. */
function appModelString(call: (length: Buffer, out: Buffer) => number): string | null {
  const out = Buffer.alloc(WIDE_CHARS * 2);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(WIDE_CHARS, 0);
  if (call(length, out) !== 0) return null;
  const text = wideString(out, 0, WIDE_CHARS);
  return text === "" ? null : text;
}

function insideDirectory(file: string, directory: string): boolean {
  const dir = directory.replace(/\\+$/, "").toLowerCase();
  return dir !== "" && file.toLowerCase().startsWith(`${dir}\\`);
}

/** Facts for one pid through one process handle; the bare exe name when it cannot be opened. */
function describe(libs: Libraries, selfSid: string | null, pid: number, ppid: number, exe: string): WindowsProcess {
  const { kernel32 } = libs;
  const fallback: WindowsProcess = { pid, ppid, image: exe, owned: false, created: null, desktop: false };
  const process = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!usableHandle(process)) return fallback;
  try {
    let image = exe;
    const buffer = Buffer.alloc(WIDE_CHARS * 2);
    const chars = Buffer.alloc(4);
    chars.writeUInt32LE(WIDE_CHARS, 0);
    if (kernel32.QueryFullProcessImageNameW(process, 0, buffer, chars) !== 0) {
      image = buffer.toString("utf16le", 0, chars.readUInt32LE(0) * 2);
    }
    const sid = processUserSid(libs, process);
    const owned = sid !== null && selfSid !== null && sid.toUpperCase() === selfSid.toUpperCase();
    const times = [Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)] as const;
    const created = kernel32.GetProcessTimes(process, times[0], times[1], times[2], times[3]) !== 0
      ? times[0].readBigUInt64LE(0)
      : null;
    let desktop = false;
    const family = appModelString((length, out) => kernel32.GetPackageFamilyName(process, length, out));
    if (family?.toLowerCase() === CODEX_DESKTOP_PACKAGE_FAMILY.toLowerCase()) {
      const fullName = appModelString((length, out) => kernel32.GetPackageFullName(process, length, out));
      const installPath = fullName === null
        ? null
        : appModelString((length, out) => kernel32.GetPackagePathByFullName(wide(fullName), length, out));
      desktop = installPath !== null && insideDirectory(image, installPath);
    }
    return { pid, ppid, image, owned, created, desktop };
  } finally {
    kernel32.CloseHandle(process);
  }
}

function snapshot(libs: Libraries): WindowsProcess[] | null {
  const { kernel32 } = libs;
  const handle = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (!usableHandle(handle)) return null;
  const raw: Array<{ pid: number; ppid: number; exe: string }> = [];
  try {
    const entry = Buffer.alloc(PROCESSENTRY32W_SIZE);
    entry.writeUInt32LE(PROCESSENTRY32W_SIZE, 0);
    if (kernel32.Process32FirstW(handle, entry) === 0) return null;
    do {
      raw.push({
        pid: entry.readUInt32LE(PE_PID),
        ppid: entry.readUInt32LE(PE_PPID),
        exe: wideString(entry, PE_EXE, MAX_PATH),
      });
      entry.writeUInt32LE(PROCESSENTRY32W_SIZE, 0);
    } while (kernel32.Process32NextW(handle, entry) !== 0);
  } finally {
    kernel32.CloseHandle(handle);
  }
  const selfSid = processUserSid(libs, kernel32.GetCurrentProcess());
  return raw.map((process) => describe(libs, selfSid, process.pid, process.ppid, process.exe));
}

function rmHolders({ rstrtmgr }: Libraries, paths: readonly string[]): number[] | null {
  if (paths.length === 0) return [];
  const handleOut = Buffer.alloc(4);
  const key = Buffer.alloc(RM_SESSION_KEY_CHARS * 2);
  if (rstrtmgr.RmStartSession(handleOut, 0, key) !== 0) return null;
  const session = handleOut.readUInt32LE(0);
  try {
    // The wide strings must outlive the call; `names` keeps them referenced until it returns.
    const names = paths.map(wide);
    const array = new BigUint64Array(names.length);
    names.forEach((name, index) => { array[index] = BigInt(ptr(name)); });
    if (rstrtmgr.RmRegisterResources(session, names.length, array, 0, null, 0, null) !== 0) return null;
    let capacity = 16;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const needed = Buffer.alloc(4);
      const count = Buffer.alloc(4);
      count.writeUInt32LE(capacity, 0);
      const info = Buffer.alloc(capacity * RM_PROCESS_INFO_SIZE);
      const reasons = Buffer.alloc(4);
      const status = rstrtmgr.RmGetList(session, needed, count, info, reasons);
      if (status === 0) {
        const pids: number[] = [];
        for (let index = 0; index < count.readUInt32LE(0); index += 1) {
          const pid = info.readUInt32LE(index * RM_PROCESS_INFO_SIZE);
          if (pid > 0) pids.push(pid);
        }
        return pids;
      }
      if (status !== ERROR_MORE_DATA) return null;
      // Holders can appear between the two calls; leave headroom instead of looping on it.
      capacity = needed.readUInt32LE(0) + 16;
    }
    return null;
  } finally {
    rstrtmgr.RmEndSession(session);
  }
}

let cachedApi: WindowsCodexApi | null = null;

export function nativeWindowsCodexApi(): WindowsCodexApi {
  if (cachedApi !== null) return cachedApi;
  let libs: Libraries | null = null;
  const load = (): Libraries => (libs ??= loadLibraries());
  cachedApi = {
    processes: () => snapshot(load()),
    holders: (paths) => rmHolders(load(), paths),
  };
  return cachedApi;
}
