// `ocs lark …`: command layer over src/lark.ts (docs/lark.md).
import { spawn } from "node:child_process";
import { openSync, readFileSync, statSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from "node:fs";
import { spawnDetached } from "./detach.ts";
import { selfCommand } from "./idle.ts";
import type { Lang } from "./i18n.ts";
import { larkMessages } from "./i18n-lark.ts";
import {
  CHAT_ID_RE, LARK_DEFAULT_INTERVAL_S, LARK_DEFAULT_TTL_MS, LARK_SENDER, MESSAGE_ID_RE, THREAD_ID_RE, larkCliPath, larkCliRunner,
  DEFAULT_HANDOFF_REACTION, dmWake, handoffReaction, isAuthError, larkDir, larkHookContext, noteWake, parseLarkJson, pollOnce, updateState, pollerLogPath, pollerPath, readState, registerWatch, removeWatch, settleInflight,
  type LarkIdentity, type LarkMessage, type LarkRun, type LarkWatch,
} from "./lark.ts";
import { claudeShortId, ownerShortId } from "./names.ts";
import { selfNameOwner } from "./roster.ts";
import { acquireLock } from "./store.ts";
import { installLarkHook, larkHookCommand, larkHookTargets, uninstallLarkHook } from "./lark-hooks.ts";
import { autostartPlan, autostartState, disableAutostart, enableAutostart, type AutostartPlan, type AutostartService } from "./lan-autostart.ts";
import { homedir } from "node:os";
import { pollerService, type PollerService } from "./lark-service.ts";
import { claudeContextTokens } from "./claude-context.ts";
// Agent party (src/party/) hooks in at three points: the `party` subcommand, one pollParty per poller round, and status lines.
import { LOOP_LIMIT, party, pollParty, sendCount } from "./party/party.ts";
import { checkReaction, memberLine, partyCommand, partyNoteText } from "./party/cli.ts";
import { partyMessages } from "./party/i18n.ts";

export const LARK_SPEC = { value: ["to", "for", "as", "interval", "with", "reply-to", "limit", "reaction"], bool: ["json", "wide", "once", "as-is", "ask", "keep", "mention-only", "all"], minPos: 1, maxPos: null } as const;
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,200}$/;
const DURATION_RE = /^(\d{1,4})(m|h|d)$/;
const UNIT = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const IDLE_EXIT_MS = 30 * 60_000;
/** Above this, status suggests a fresh session for the group: every wake re-reads the whole context. */
const CONTEXT_WARN_TOKENS = 100_000;

/** Same list as the cursor receiver: the poller must not speak as the session that started it. */
const SESSION_KEYS = ["CODEX_THREAD_ID", "CODEX_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDECODE", "OCS_PI_SESSION_ID", "PI_SESSION_ID", "OCS_OPENCODE_SESSION_ID", "OPENCODE_SESSION_ID", "GROK_SESSION_ID",
  "HERMES_SESSION_ID", "HERMES_SESSION_SOURCE", "HERMES_UI_SESSION_ID",
  "ANTIGRAVITY_AGENT", "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_TRAJECTORY_ID", "ANTIGRAVITY_SOURCE_METADATA",
  "ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN", "CURSOR_AGENT", "CURSOR_CONVERSATION_ID", "CURSOR_REQUEST_ID"];

export function larkEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const key of SESSION_KEYS) delete clean[key];
  clean.OCS_NAME = LARK_SENDER;
  return clean;
}

export interface Parsed { positional: string[]; flags: Map<string, string | true> }

export async function cmdLark(parsed: Parsed, lang: Lang, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const L = larkMessages(lang);
  const sub = parsed.positional[0];
  const rest = parsed.positional.slice(1);
  const flag = (name: string) => { const v = parsed.flags.get(name); return typeof v === "string" ? v : undefined; };
  const allowed: Record<string, string[]> = {
    send: ["to", "for", "wide", "once"], reply: ["to", "for", "once"], watch: ["to", "for", "as", "wide", "once"], unwatch: [], list: ["json"],
    start: ["interval"], serve: ["interval", "once"], status: ["json"], stop: [], hook: [], autostart: [], config: [],
    party: ["to", "with", "reply-to", "limit", "json", "as-is", "ask", "keep", "mention-only", "all", "reaction"],
  };
  if (sub === undefined || allowed[sub] === undefined) throw new Error(L.usage);
  for (const key of parsed.flags.keys()) if (!allowed[sub]!.includes(key)) throw new Error(L.usage);
  if (sub === "hook") return hook(rest, L, env);
  if (sub === "config") return config(rest, L, partyMessages(lang), env);
  if (process.platform === "win32" && !["list", "status", "unwatch"].includes(sub)) throw new Error(L.windows);
  if (sub === "party") return partyCommand(rest, parsed, lang, env, {
    resolveOwner: (explicit) => resolveOwner(explicit, L, env),
    selfUser: async (run) => (await selfIds(run)).user,
    reportPoller: () => reportPoller(L, env),
    autostartPlan: () => larkAutostartPlan(env),
  });

  switch (sub) {
    case "list": return listWatches(parsed.flags.has("json"), L, env);
    case "status": return status(parsed.flags.has("json"), L, partyMessages(lang), env);
    case "autostart": {
      const arg = rest[0];
      if (rest.length !== 1 || (arg !== "on" && arg !== "off")) throw new Error(L.usage);
      const plan = larkAutostartPlan(env);
      if (plan === null) throw new Error(L.autostartUnsupported);
      if (arg === "on") {
        console.log(L.autostartOn(enableAutostart(plan)));
        if (readPoller(env) !== null) await reportPoller(L, env); // hand the running poller to the service manager
      } else console.log(L.autostartOff(disableAutostart(plan)));
      return;
    }
    case "stop": return stop(L, env);
    case "unwatch": {
      const id = rest[0];
      if (rest.length !== 1 || id === undefined || !MESSAGE_ID_RE.test(id)) throw new Error(L.usage);
      console.log(removeWatch(id, env) ? L.removed(id) : L.notWatched(id));
      return;
    }
    case "start": case "serve": {
      if (rest.length !== 0) throw new Error(L.usage);
      const interval = parseInterval(flag("interval"), L);
      if (sub === "serve") return serve(interval, parsed.flags.has("once"), lang, env);
      const pid = await ensurePoller(interval, env);
      if (pid === null) throw new Error(L.pollerFailed(pollerLogPath(env)));
      console.log(L.pollerUp(pid));
      return;
    }
  }

  const bin = larkCliPath(env);
  if (bin === null) throw new Error(L.noCli);
  const run = larkCliRunner(bin, env);
  const owner = resolveOwner(flag("to"), L, env);
  const ttl = parseTtl(flag("for"), L);

  if (sub === "watch") {
    const id = rest[0];
    if (rest.length !== 1 || id === undefined) throw new Error(L.usage);
    if (!MESSAGE_ID_RE.test(id)) throw new Error(L.badMessageId(id));
    const as = parseAs(flag("as"), L);
    const result = parseLarkJson(await run(["im", "+messages-mget", "--as", as, "--message-ids", id, "--format", "json"]));
    if (!result.ok) throw new Error(L.lookupFailed(id, result.error.message || result.error.type));
    const message = ((result.data.messages as LarkMessage[] | undefined) ?? []).find((m) => m.message_id === id);
    if (message === undefined || typeof message.chat_id !== "string" || !CHAT_ID_RE.test(message.chat_id)) throw new Error(L.lookupFailed(id, "not found"));
    const watch = registerWatch({ id, chat: message.chat_id, as, owner, ttlMs: ttl, chatWide: parsed.flags.has("wide"), once: parsed.flags.has("once"),
      thread: typeof message.thread_id === "string" && THREAD_ID_RE.test(message.thread_id) ? message.thread_id : null,
      position: Number.isFinite(Number(message.message_position)) ? Number(message.message_position) : null }, env);
    console.error(L.watching(watch.id, owner, new Date(watch.expires).toLocaleString()));
    await reportPoller(L, env);
    return;
  }

  // send / reply: pass the flags through to lark-cli, then register what it sent.
  if (rest.some((a) => a === "--format" || a === "--json" || a === "-q" || a === "--jq" || a.startsWith("--format=") || a.startsWith("--jq="))) throw new Error(L.ownFormat);
  const args = rest.includes("--as") ? [...rest] : ["--as", "user", ...rest];
  const asIndex = args.indexOf("--as");
  const as = parseAs(args[asIndex + 1], L);
  const command = sub === "send" ? "+messages-send" : "+messages-reply";
  const result = await run(["im", command, ...args, "--format", "json"]);
  process.stdout.write(result.stdout);
  if (result.stderr !== "") process.stderr.write(result.stderr);
  const parsedResult = parseLarkJson(result);
  if (!parsedResult.ok || result.code !== 0) {
    process.exitCode = result.code === 0 || result.code === null ? 1 : result.code;
    console.error(L.sendFailed);
    return;
  }
  if (args.includes("--dry-run")) return;
  const id = String(parsedResult.data.message_id ?? "");
  const chat = String(parsedResult.data.chat_id ?? "");
  if (!MESSAGE_ID_RE.test(id) || !CHAT_ID_RE.test(chat)) { console.error(L.lookupFailed(id, "lark-cli returned no message_id/chat_id")); process.exitCode = 1; return; }
  // Chat-wide is opt-in: as the user, a direct chat is that person's whole conversation with them.
  const sentAs = parsedResult.identity === "bot" || parsedResult.identity === "user" ? parsedResult.identity : as;
  const watch = registerWatch({ id, chat, as: sentAs, owner, ttlMs: ttl, chatWide: parsed.flags.has("wide"), once: parsed.flags.has("once") }, env);
  console.error(L.watching(watch.id, owner, new Date(watch.expires).toLocaleString()));
  await reportPoller(L, env);
}

/** `ocs lark hook` (PostToolUse, stdin JSON) or `hook install|uninstall`. The hook itself never fails the tool call. */
function hook(rest: string[], L: ReturnType<typeof larkMessages>, env: NodeJS.ProcessEnv): void {
  if (rest.length === 0) {
    if (process.platform === "win32") return;
    try {
      const input = JSON.parse(readFileSync(0, "utf8")) as unknown;
      const watched = new Set(readState(env).watches.map((w) => w.id));
      const context = larkHookContext(input, watched, { reminder: L.reminder });
      if (context !== null) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } }));
    } catch { /* never break the host's tool call */ }
    return;
  }
  const action = rest[0];
  if (rest.length !== 1 || (action !== "install" && action !== "uninstall")) throw new Error(L.usage);
  const targets = larkHookTargets(env);
  if (targets.length === 0) { console.log(L.hookNoHost); return; }
  let failed = false;
  for (const target of targets) {
    const result = action === "install" ? installLarkHook(target.path, larkHookCommand()) : uninstallLarkHook(target.path);
    if (!result.ok) { failed = true; console.error(L.hookFailed(target.path, result.error)); continue; }
    if (!result.changed) { console.log(action === "install" ? L.hookPresent(target.path) : L.hookAbsent(target.path)); continue; }
    console.log(action === "install" ? L.hookInstalled(target.path) : L.hookRemoved(target.path));
    if (result.backup !== null) console.log(L.hookBackup(result.backup));
    if (action === "install" && target.host === "codex") console.log(L.codexTrust);
  }
  if (failed) process.exitCode = 1;
}

function resolveOwner(explicit: string | undefined, L: ReturnType<typeof larkMessages>, env: NodeJS.ProcessEnv): string {
  if (explicit !== undefined) {
    if (!OWNER_RE.test(explicit) || explicit.toLowerCase() === LARK_SENDER) throw new Error(L.badOwner(explicit));
    return explicit;
  }
  // The stable short id, not a renameable name: a later rename must not strand the watch.
  const owner = selfNameOwner(env);
  if (owner === null) throw new Error(L.noOwner);
  const id = owner.kind === "claude" ? claudeShortId(owner.session.sessionId) : ownerShortId(owner);
  if (id === null || !OWNER_RE.test(id)) throw new Error(L.noOwner);
  return id;
}

function parseTtl(value: string | undefined, L: ReturnType<typeof larkMessages>): number {
  if (value === undefined) return LARK_DEFAULT_TTL_MS;
  const match = DURATION_RE.exec(value);
  const ms = match === null ? 0 : Number(match[1]) * UNIT[match[2] as keyof typeof UNIT];
  if (ms < 60_000 || ms > 30 * 86_400_000) throw new Error(L.badDuration(value));
  return ms;
}

function parseInterval(value: string | undefined, L: ReturnType<typeof larkMessages>): number {
  if (value === undefined) return LARK_DEFAULT_INTERVAL_S;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 5 || n > 3600) throw new Error(L.badInterval(value));
  return n;
}

function parseAs(value: string | undefined, L: ReturnType<typeof larkMessages>): LarkIdentity {
  if (value === undefined) return "user";
  if (value !== "user" && value !== "bot") throw new Error(L.badAs(value));
  return value;
}

function listWatches(json: boolean, L: ReturnType<typeof larkMessages>, env: NodeJS.ProcessEnv): void {
  const watches = readState(env).watches.filter((w) => w.expires > Date.now());
  if (json) { console.log(JSON.stringify(watches)); return; }
  if (watches.length === 0) { console.log(L.none); return; }
  for (const w of watches) console.log(watchLine(w));
}

function watchLine(w: LarkWatch): string {
  return [w.id, w.as, w.chat, w.thread ?? "-", "→ " + w.owner, "until " + new Date(w.expires).toLocaleString(),
    w.chatWide ? "wide" : w.p2p === true ? "p2p" : "", w.replies.length > 0 ? w.replies.length + " repl." : ""].filter((s) => s !== "").join("  ");
}

interface PollerRecord { pid: number; interval: number; started: number; lastPoll?: number; lastError?: string; code?: string }

/** Which ocs build this process runs (path + mtime): a poller started before `ocs upgrade` is replaced on the next start. */
export function codeStamp(): string {
  return selfCommand().map((p) => { try { return p + "@" + String(statSync(p).mtimeMs); } catch { return p; } }).join("|");
}

function readPoller(env: NodeJS.ProcessEnv): PollerRecord | null {
  try {
    const record = JSON.parse(readFileSync(pollerPath(env), "utf8")) as PollerRecord;
    if (!Number.isInteger(record.pid) || record.pid <= 0) return null;
    process.kill(record.pid, 0);
    return record;
  } catch {
    return null;
  }
}

function writePoller(record: PollerRecord, env: NodeJS.ProcessEnv): void {
  const tmp = pollerPath(env) + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  renameSync(tmp, pollerPath(env));
}

async function status(json: boolean, L: ReturnType<typeof larkMessages>, P: ReturnType<typeof partyMessages>, env: NodeJS.ProcessEnv): Promise<void> {
  const poller = readPoller(env);
  const state = readState(env);
  const live = state.watches.filter((w) => w.expires > Date.now());
  const p = party(state);
  const plan = larkAutostartPlan(env);
  const autostart = plan === null ? null : autostartState(plan);
  const owners = [...new Set([...live.map((w) => w.owner), ...p.members.map((m) => m.owner)])];
  const running = owners.length === 0 ? new Map<string, string>() : await liveAddresses(env);
  // Only local session addresses: name@peer, the agy / cursor receivers are not in `ocs who`'s local list.
  const missing = owners.filter((o) => running !== null && !o.includes("@") && !["agy", "cursor"].includes(o.toLowerCase()) && !running.has(o.toLowerCase()));
  const parked = state.parked ?? {};
  // How much each live Claude wake target re-reads on every wake (read-only; nothing when unknown).
  const contexts: Record<string, number> = {};
  for (const owner of owners) {
    const id = running?.get(owner.toLowerCase()) ?? "";
    const m = /^claude-([0-9a-f]{8})$/.exec(id);
    const tokens = m === null ? null : claudeContextTokens(m[1]!, env);
    if (tokens !== null) contexts[owner] = tokens;
  }
  if (json) {
    console.log(JSON.stringify({ poller, watches: live.length, autostart, members: p.members, sends: p.sends, limit: LOOP_LIMIT,
      notRunning: running === null ? null : missing, parked, contexts }));
    return;
  }
  console.log(poller === null ? L.pollerOff : L.pollerUp(poller.pid) + (poller.lastError ? " — " + poller.lastError : ""));
  const kept = p.members.some((m) => m.keep === true);
  if (autostart !== null && (autostart !== "off" || kept)) console.log(L.statusAutostart(autostart, kept));
  // The login item exists but the manager has it unloaded: it will not start the poller, not even at login (#134).
  if (autostart === "on" && plan !== null && typeof process.getuid === "function" && pollerService(plan, process.platform, process.getuid())?.loaded?.() === false) console.log(L.statusNotLoaded);
  console.log(live.length === 0 ? L.none : "ocs lark: " + live.length + " watched message(s)");
  for (const w of live) console.log(watchLine(w));
  for (const m of p.members) console.log(memberLine(m, sendCount(p, m), P));
  if (running === null && owners.length > 0) console.log(L.statusWhoFailed);
  for (const [owner, tokens] of Object.entries(contexts)) console.log(L.statusContext(owner, tokens, tokens >= CONTEXT_WARN_TOKENS));
  for (const owner of owners) {
    const gone = missing.includes(owner);
    const held = parked[owner];
    if (!gone && held === undefined) continue;
    console.log(L.statusOwnerGone(owner, gone, held === undefined ? null : { count: held.count, since: new Date(held.since).toLocaleString() }));
  }
}

export function larkAutostartPlan(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, home = homedir()): AutostartPlan | null {
  const service: AutostartService = {
    label: "com.leeguooooo.ocs.lark",
    args: ["lark", "serve"],
    unit: "ocs-lark.service",
    description: "ocs lark poller (open-cross-session)",
    windows: null,
    log: pollerLogPath(env),
    restartOnFailure: true,
  };
  return autostartPlan(platform, selfCommand(), env, home, service);
}

/** Lower-cased addresses `ocs who` lists as live (ids, names, workspace aliases); null when it could not tell. */
async function liveAddresses(env: NodeJS.ProcessEnv): Promise<Map<string, string> | null> {
  const [command, ...args] = selfCommand();
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const child = spawn(command!, [...args, "who", "--json"], { env: larkEnvironment(env), stdio: ["ignore", "pipe", "ignore"] });
    const finish = (value: Map<string, string> | null) => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { child.kill("SIGTERM"); finish(null); }, 30_000);
    child.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) return finish(null);
      try {
        const entries = (JSON.parse(out) as { entries?: Array<Record<string, unknown>> }).entries ?? [];
        // Every address a live session answers to → its id (claude-<8hex>, codex-<8hex>, …).
        const map = new Map<string, string>();
        for (const e of entries) {
          const id = typeof e.id === "string" ? e.id : "";
          for (const key of ["id", "name", "workspaceAlias", "address"]) if (typeof e[key] === "string") map.set((e[key] as string).toLowerCase(), id);
        }
        finish(map);
      } catch { finish(null); }
    });
  });
}

/** `ocs lark config reaction [<emoji_type>|default]`: the reaction put on a message once its agent has it (#138). */
function config(rest: string[], L: ReturnType<typeof larkMessages>, P: ReturnType<typeof partyMessages>, env: NodeJS.ProcessEnv): void {
  if (rest[0] !== "reaction" || rest.length > 2) throw new Error(L.usage);
  const value = rest[1];
  if (value === undefined) {
    const state = readState(env);
    console.log(L.reactionShow(handoffReaction(state), state.reaction === undefined));
    return;
  }
  if (value !== "default") checkReaction(value, { ...L, ...P });
  updateState(env, (state) => { if (value === "default") delete state.reaction; else state.reaction = value; });
  console.log(L.reactionSet(value === "default" ? DEFAULT_HANDOFF_REACTION : value));
}

async function stop(L: ReturnType<typeof larkMessages>, env: NodeJS.ProcessEnv): Promise<void> {
  const poller = readPoller(env);
  if (poller === null) { console.log(L.pollerOff); return; }
  process.kill(poller.pid, "SIGTERM");
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && readPoller(env) !== null) await new Promise((r) => setTimeout(r, 100));
  if (readPoller(env) !== null) throw new Error(L.stopTimeout);
  console.log(L.pollerStopped);
}

async function reportPoller(L: ReturnType<typeof larkMessages>, env: NodeJS.ProcessEnv): Promise<void> {
  const pid = await ensurePoller(LARK_DEFAULT_INTERVAL_S, env);
  console.error(pid === null ? L.pollerFailed(pollerLogPath(env)) : L.pollerUp(pid));
}

/** Start the detached poller unless one is running; returns its pid (null = not confirmed). */
/** The login service that should own the poller: only when the lark login item is on for this OCS_HOME. */
function loginService(env: NodeJS.ProcessEnv): { service: PollerService; plan: AutostartPlan & { kind: "file" } } | null {
  if (env.OCS_LARK_SERVICE === "off" || typeof process.getuid !== "function") return null;
  const plan = larkAutostartPlan(env);
  if (plan === null || plan.kind !== "file") return null;
  let state = autostartState(plan);
  // Written by an older ocs with exactly these settings (same program, OCS_HOME and log) but without
  // restart-on-crash: bring it up to date (#134). Anything else (another install or home) stays "stale".
  if (state === "stale" && isLegacyOf(plan)) {
    enableAutostart(plan);
    state = "on";
  }
  if (state !== "on") return null;
  const service = pollerService(plan, process.platform, process.getuid());
  return service === null ? null : { service, plan };
}

/** The login item an ocs before #134 wrote for the same settings. */
export function legacyContent(content: string): string {
  return content
    .replace(/<key>KeepAlive<\/key>\n  <dict>\n    <key>SuccessfulExit<\/key>\n    <false\/>\n  <\/dict>\n  <key>ThrottleInterval<\/key>\n  <integer>30<\/integer>/, "<key>KeepAlive</key>\n  <false/>")
    .replace("Restart=on-failure\nRestartSec=30", "Restart=no");
}

function isLegacyOf(plan: AutostartPlan & { kind: "file" }): boolean {
  try {
    return readFileSync(plan.path, "utf8") === legacyContent(plan.content) && legacyContent(plan.content) !== plan.content;
  } catch {
    return false;
  }
}

/**
 * The manager keeps the login item it loaded; a rewritten file only counts once reloaded. We remember which version
 * of the file the manager last loaded (its mtime) and reload until it is the current one.
 */
function loadedStampPath(env: NodeJS.ProcessEnv): string { return pollerPath(env) + ".loaded"; }
function fileStamp(path: string): string { try { return String(statSync(path).mtimeMs); } catch { return ""; } }
function needsReload(plan: { path: string }, env: NodeJS.ProcessEnv): boolean {
  try { return readFileSync(loadedStampPath(env), "utf8") !== fileStamp(plan.path); } catch { return true; }
}
function markLoaded(plan: { path: string }, env: NodeJS.ProcessEnv): void {
  try { writeFileSync(loadedStampPath(env), fileStamp(plan.path), { mode: 0o600 }); } catch { /* next time */ }
}

let ensureQueue: Promise<unknown> = Promise.resolve();

export function ensurePoller(interval: number, env: NodeJS.ProcessEnv, given?: PollerService | null): Promise<number | null> {
  // In one process the calls queue up here (the file lock below is per process and would spin on itself).
  const run = ensureQueue.then(() => ensurePollerSerial(interval, env, given));
  ensureQueue = run.catch(() => {});
  return run;
}

async function ensurePollerSerial(interval: number, env: NodeJS.ProcessEnv, given?: PollerService | null): Promise<number | null> {
  mkdirSync(larkDir(env), { recursive: true, mode: 0o700 });
  // Every party send / lark send runs this; several sessions at once raced each other's stop-and-restart and
  // could leave nothing running (#134). One at a time; a dead holder's lock is broken by pid. Without the lock we
  // change nothing: whoever holds it is doing the work.
  let unlock: () => void;
  try {
    unlock = acquireLock(pollerPath(env) + ".ensure", { ...env, OCS_LOCK_TIMEOUT_MS: "120000" });
  } catch {
    return readPoller(env)?.pid ?? null;
  }
  try {
    let service: PollerService | null = given ?? null;
    let plan: { path: string } | null = null;
    if (given === undefined) {
      const login = loginService(env);
      service = login?.service ?? null;
      plan = login?.plan ?? null;
    }
    // The login item runs the default interval; a custom one stays a plain background process.
    if (interval !== LARK_DEFAULT_INTERVAL_S) service = null;
    const reload = service !== null && plan !== null && needsReload(plan, env);
    const start = async (): Promise<boolean> => {
      const ok = await service!.start(reload);
      if (ok && reload) markLoaded(plan!, env);
      return ok;
    };
    return await ensurePollerLocked(interval, env, service, reload, start);
  } finally {
    unlock();
  }
}

async function waitForNewPoller(env: NodeJS.ProcessEnv, old: number | null, ms: number): Promise<number | null> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const record = readPoller(env);
    if (record !== null && record.pid !== old) return record.pid;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

async function ensurePollerLocked(interval: number, env: NodeJS.ProcessEnv, service: PollerService | null, reload: boolean,
  start: () => Promise<boolean>): Promise<number | null> {
  const running = readPoller(env);
  const owned = running !== null && service !== null && service.pid() === running.pid;
  if (running !== null && running.code === codeStamp() && (service === null || owned) && !reload) return running.pid;
  if (running !== null && owned) {
    // The manager's own poller (older build, or its login item changed): the manager restarts it, in one step.
    // Never stop it ourselves: a poller stopped by SIGTERM exits cleanly and the manager would not bring it back.
    if (!(await start())) return running.pid;
    return await waitForNewPoller(env, running.pid, 15_000) ?? running.pid;
  }
  if (running !== null) {
    // An older build (e.g. still running after ocs upgrade) would ignore what the new one stored, and one started
    // from a shell can die with that shell while the login item exists: replace it.
    try { process.kill(running.pid, "SIGTERM"); } catch { /* already gone */ }
    const until = Date.now() + 15_000;
    while (Date.now() < until && readPoller(env) !== null) await new Promise((r) => setTimeout(r, 100));
    if (readPoller(env) !== null) return running.pid;
  }
  if (service !== null && await start()) {
    const pid = await waitForNewPoller(env, null, 10_000);
    if (pid !== null) return pid;
  }
  mkdirSync(larkDir(env), { recursive: true, mode: 0o700 });
  const log = openSync(pollerLogPath(env), "a", 0o600);
  const [command, ...args] = selfCommand();
  const child = spawnDetached(command!, [...args, "lark", "serve", "--interval", String(interval)], {
    env: larkEnvironment(env), stdio: ["ignore", log, log],
  });
  child.unref();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const record = readPoller(env);
    if (record !== null) return record.pid;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

function stamp(line: string): void {
  process.stdout.write(new Date().toISOString() + " " + line + "\n");
}

/** Our own sender ids from lark-cli auth status: the user's open_id and the app id. */
async function selfIds(run: LarkRun): Promise<Partial<Record<LarkIdentity, string>>> {
  const result = await run(["auth", "status"]);
  const ids: Partial<Record<LarkIdentity, string>> = {};
  try {
    const status = JSON.parse(result.stdout.slice(result.stdout.indexOf("{"))) as { appId?: string; identities?: { user?: { openId?: string } } };
    if (typeof status.appId === "string") ids.bot = status.appId;
    if (typeof status.identities?.user?.openId === "string") ids.user = status.identities.user.openId;
  } catch { /* unknown: nothing is excluded by id, watch ids still are */ }
  return ids;
}

/** `ocs dm --json`; a wake parked for lack of a live session is recorded for `ocs lark status` (exit 0 alone does not say it). */
function runDm(owner: string, text: string, env: NodeJS.ProcessEnv, onWake?: (wake: string | null) => void): Promise<number | null | "timeout"> {
  const [command, ...args] = selfCommand();
  return new Promise((resolve) => {
    let done = false;
    const child = spawn(command!, [...args, "dm", "--json", "--as", LARK_SENDER, "--", owner, text], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    const timer = setTimeout(() => { if (!done) { done = true; resolve("timeout"); } }, 90_000);
    child.on("error", () => { if (!done) { done = true; clearTimeout(timer); resolve(null); } });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (out.trim() !== "") stamp("dm " + owner + ": " + out.trim().split("\n").join(" | ").slice(0, 400));
      const wake = dmWake(out);
      try { noteWake(env, owner, wake, Date.now()); } catch { /* status only */ }
      onWake?.(wake);
      if (wake === "parked") stamp("dm " + owner + ": no live session; the message is parked, not seen (ocs lark status)");
      resolve(code);
    });
  });
}

async function serve(interval: number, once: boolean, lang: Lang, env: NodeJS.ProcessEnv): Promise<void> {
  const L = larkMessages(lang);
  const bin = larkCliPath(env);
  if (bin === null) throw new Error(L.noCli);
  mkdirSync(larkDir(env), { recursive: true, mode: 0o700 });
  // One poller per OCS_HOME: a lock file held for the process lifetime (stale ones are broken by pid).
  let unlock: () => void;
  try {
    unlock = acquireLock(pollerPath(env) + ".lock", { ...env, OCS_LOCK_TIMEOUT_MS: "300" });
  } catch {
    throw new Error(L.pollerBusy(readPoller(env)?.pid ?? 0));
  }
  const clean = larkEnvironment(env);
  const run = larkCliRunner(bin, clean);
  const record: PollerRecord = { pid: process.pid, interval, started: Date.now(), code: codeStamp() };
  writePoller(record, env);
  let stopping = false;
  let wake: (() => void) | null = null;
  const onSignal = () => { stopping = true; wake?.(); };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  stamp("poller started (pid " + process.pid + ", every " + interval + "s)");
  settleInflight(env, stamp);
  let ids = await selfIds(run);
  // The hand-off reaction ("Typing" unless `ocs lark config reaction` or the group's --reaction says otherwise) on
  // a message once its agent has it: the sender sees it is being looked at. Read from state each time, so a new
  // setting needs no restart. Not when the wake was parked (no live session): nobody is looking. Deliveries and
  // reactions run one at a time.
  let lastParked = false;
  const deliver = (owner: string, text: string) => runDm(owner, text, clean, (wake) => { lastParked = wake === "parked"; });
  const react = async (messageId: string, as: LarkIdentity, emoji?: string) => {
    if (lastParked) return;
    const r = parseLarkJson(await run(["im", "reactions", "create", "--as", as, "--params", JSON.stringify({ message_id: messageId }),
      "--data", JSON.stringify({ reaction_type: { emoji_type: emoji ?? handoffReaction(readState(env)) } }), "--format", "json"]));
    if (!r.ok) stamp("reaction on " + messageId + " failed: " + (r.error.message || r.error.type));
  };
  let lastActive = Date.now();
  let round = 0;
  try {
    while (!stopping) {
      if (++round % 60 === 0) ids = await selfIds(run);
      try {
        const report = await pollOnce({
          env, run, now: Date.now, log: stamp, selfIds: ids,
          text: { replied: L.replied, replyHint: L.replyHint, quoted: L.quoted, onlyLark: L.onlyLark, stop: L.stop, ended: L.ended },
          deliver,
          react,
          authFailed: async (owners, error) => {
            stamp("auth failure: " + error.type + " " + error.subtype + " " + error.message);
            for (const owner of owners) await runDm(owner, L.authFailed(error.type + (error.subtype ? "/" + error.subtype : "")), clean);
          },
        });
        const partyReport = await pollParty({
          env, run, now: Date.now, log: stamp, selfUser: ids.user, react: (id, emoji) => react(id, "user", emoji),
          text: partyNoteText(lang),
          deliver,
          onError: async (error) => {
            if (!isAuthError(error)) return;
            const notify = updateState(env, (state) => {
              if (state.authNotified !== 0 && Date.now() - state.authNotified < 3_600_000) return false;
              state.authNotified = Date.now();
              return true;
            });
            if (!notify) return;
            stamp("auth failure: " + error.type + " " + error.subtype + " " + error.message);
            for (const owner of new Set(party(readState(env)).members.map((m) => m.owner))) await runDm(owner, L.authFailed(error.type + (error.subtype ? "/" + error.subtype : "")), clean);
          },
        });
        record.lastPoll = Date.now();
        record.lastError = report.errors[0] ?? partyReport.errors[0];
        const errors = [...report.errors, ...partyReport.errors];
        if (errors.length > 0) stamp("errors: " + errors.join("; "));
        if (report.watches > 0 || partyReport.members > 0) lastActive = Date.now();
      } catch (error) {
        record.lastError = error instanceof Error ? error.message : String(error);
        stamp("round failed: " + record.lastError);
      }
      writePoller(record, env);
      if (once) break;
      if (Date.now() - lastActive > IDLE_EXIT_MS) { stamp("no watched messages or party members for 30 min; exiting (ocs lark send/watch/party join starts it again)"); break; }
      await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, interval * 1000); });
      wake = null;
    }
  } finally {
    try { if (readPoller(env)?.pid === process.pid || JSON.parse(readFileSync(pollerPath(env), "utf8")).pid === process.pid) unlinkSync(pollerPath(env)); } catch { /* gone */ }
    unlock();
    stamp("poller stopped");
  }
}
