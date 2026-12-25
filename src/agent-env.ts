// Host-neutral session identity (leeguooooo/plugins#57). A host that is not one of the tools ocs
// knows sets AGENT_HOST (its name) and AGENT_SESSION_ID (a stable id per session) for the commands
// its agent runs. The tools' own variables keep working and always win: nested agents inherit
// their parent's environment, and AGENT_* may be the parent's.
import { createHash } from "node:crypto";
import { NAME_RE } from "./store.ts";

export const AGENT_HOST_ENV = "AGENT_HOST";
export const AGENT_SESSION_ID_ENV = "AGENT_SESSION_ID";

/** The variable each known host uses for the same id. */
const NATIVE: Record<string, string> = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
  pi: "PI_SESSION_ID",
  opencode: "OCS_OPENCODE_SESSION_ID",
  grok: "GROK_SESSION_ID",
  hermes: "HERMES_SESSION_ID",
};
const SESSION_MARKERS = [...Object.values(NATIVE), "OCS_PI_SESSION_ID", "OPENCODE_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID"];

const agentHost = (env: NodeJS.ProcessEnv): string => (env[AGENT_HOST_ENV] ?? "").trim().toLowerCase();

/** For a known host, copy AGENT_SESSION_ID to that host's own variable, unless a session is already marked. */
export function applyAgentEnv(env: NodeJS.ProcessEnv): void {
  const id = env[AGENT_SESSION_ID_ENV], native = NATIVE[agentHost(env)];
  if (!id || native === undefined || SESSION_MARKERS.some((key) => env[key])) return;
  env[native] = id;
  // Hermes proves a per-command binding with a second variable.
  if (native === "HERMES_SESSION_ID") env.HERMES_SESSION_SOURCE ||= AGENT_SESSION_ID_ENV;
}

/** Sender name for any other host: `<host>-<id>`, or a hash of the id when it does not fit a name. */
export function genericAgentName(env: NodeJS.ProcessEnv): string | null {
  const id = env[AGENT_SESSION_ID_ENV], host = agentHost(env) || "agent";
  if (!id || NATIVE[host] !== undefined) return null;
  const full = `${host}-${id}`;
  if (NAME_RE.test(full)) return full;
  const hashed = `${host}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}`;
  return NAME_RE.test(hashed) ? hashed : null;
}
