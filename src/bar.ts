// `ocs bar`: one answer for a status bar about every live Claude session on this machine, instead of
// `whoami` + `inbox` + `lan status` per session twice a minute.

import { listNativeSessions, type NativeClaudeSession } from "./claude-inject.ts";
import { isCodexThreadId } from "./codex-sessions.ts";
import { listInboxThreadsFor, type InboxIdentityContext } from "./inbox.ts";
import { activePeers, liveDaemonState } from "./lan-store.ts";
import { claudeShortId, listOcsNames, ocsNameFor, type OcsNameEntry } from "./names.ts";
import { claudeSenderName, claudeSessionIdentity, selfIdentity, shadowFreeWorkspaceAlias } from "./roster.ts";
import { seenWakes } from "./seen-wakes.ts";
import { verifiedClaudeWorkspaceIdentity } from "./workspace-registry.ts";

export interface BarSession {
  session_id: string;
  /** Same values as `ocs whoami --json --session <session_id>`. */
  id: string | null;
  name: string | null;
  session: string | null;
  /** Unread messages over all threads of `ocs inbox`; null when they could not be determined. */
  unread: number | null;
}

export interface BarReport {
  v: 1;
  sessions: BarSession[];
  /** null when the LAN state could not be read. */
  lan: { running: boolean; peers: Array<{ label: string; name: string; last_seen: string | null }> } | null;
}

/**
 * Inbox identity of one given Claude session (`--session`, `ocs bar`). The caller is not inside its
 * process tree, so $OCS_NAME plays no part, and the seen evidence is that session's own record only.
 */
export function claudeInboxIdentity(
  session: NativeClaudeSession,
  sessions: readonly NativeClaudeSession[],
  names: readonly OcsNameEntry[],
  env: NodeJS.ProcessEnv = process.env,
): InboxIdentityContext | null {
  const primaryName = claudeSenderName(session);
  if (primaryName === null) return null;
  const identities = new Set([selfIdentity(primaryName), claudeSessionIdentity(session)]);
  // #62: DMs sent to `codex-<uuid>` by older versions are routed to this name identity.
  if (isCodexThreadId(primaryName)) identities.add(`name:codex-${primaryName.toLowerCase()}`);
  const mentionNames = new Set([primaryName]);
  const own = ocsNameFor({ kind: "claude", session }, names);
  if (own !== null) mentionNames.add(own.name);
  const alias = shadowFreeWorkspaceAlias(session, sessions, names);
  if (alias !== null) mentionNames.add(alias);
  try {
    const workspace = verifiedClaudeWorkspaceIdentity(session, sessions, env);
    if (workspace.identity !== null) identities.add(workspace.identity);
  } catch {
    // Stable identity unavailable: keep the exact harness identity only.
  }
  return {
    primaryName,
    identities: [...identities],
    mentionNames: [...mentionNames],
    ...(session.sessionId === null ? {} : { seen: seenWakes({ kind: "claude", sessionId: session.sessionId }, env) }),
  };
}

function lanReport(env: NodeJS.ProcessEnv): BarReport["lan"] {
  try {
    return {
      running: liveDaemonState(env) !== null,
      peers: activePeers(env).map((peer) => ({ label: peer.label, name: peer.name, last_seen: peer.last_seen ?? null })),
    };
  } catch {
    return null;
  }
}

/** Not strictly read-only: like `ocs inbox` it saves the cursor over messages a session has seen. */
export function barReport(env: NodeJS.ProcessEnv = process.env): BarReport {
  const all = listNativeSessions(env);
  const names = listOcsNames(env);
  const ids = new Set<string>();
  const sessions: BarSession[] = [];
  const asked: Array<{ entry: BarSession; context: InboxIdentityContext }> = [];
  for (const session of all) {
    // First one wins, as with `--session <id>`.
    if (session.sessionId === null || ids.has(session.sessionId)) continue;
    ids.add(session.sessionId);
    const entry: BarSession = {
      session_id: session.sessionId,
      id: claudeShortId(session.sessionId),
      name: ocsNameFor({ kind: "claude", session }, names)?.name ?? null,
      session: session.name,
      unread: null,
    };
    sessions.push(entry);
    try {
      const context = claudeInboxIdentity(session, all, names, env);
      if (context !== null) asked.push({ entry, context });
    } catch {
      // Only this session has no count.
    }
  }
  // A damaged channel costs only its own messages.
  const threads = listInboxThreadsFor(asked.map(({ context }) => context), env, () => {});
  asked.forEach(({ entry }, i) => {
    entry.unread = threads[i]!.reduce((sum, thread) => sum + thread.unread, 0);
  });
  return { v: 1, sessions, lan: lanReport(env) };
}
