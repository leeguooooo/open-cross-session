// `ocs lark …`: command layer over src/lark.ts (docs/lark.md).
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, statSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from "node:fs";
import { spawnDetached } from "./detach.ts";
import { selfCommand } from "./idle.ts";
import type { Lang } from "./i18n.ts";
import { larkMessages } from "./i18n-lark.ts";
import {
  CHAT_ID_RE, LARK_DEFAULT_INTERVAL_S, LARK_DEFAULT_TTL_MS, LARK_SENDER, MESSAGE_ID_RE, THREAD_ID_RE, larkCliPath, larkCliRunner,
  dmWake, isAuthError, larkDir, larkHookContext, noteWake, parseLarkJson, pollOnce, updateState, pollerLogPath, pollerPath, readState, registerWatch, removeWatch, settleInflight,
  type LarkIdentity, type LarkMessage, type LarkRun,
} from "./lark.ts";
import { claudeShortId, ownerShortId } from "./names.ts";
import { selfNameOwner } from "./roster.ts";
import { acquireLock } from "./store.ts";
import { installLarkHook, larkHookCommand, larkHookTargets, uninstallLarkHook } from "./lark-hooks.ts";
import { autostartPlan, autostartState, disableAutostart, enableAutostart, type AutostartPlan, type AutostartService } from "./lan-autostart.ts";
import { homedir } from "node:os";
import { LOOP_LIMIT, partyGroupName, partyTitle, beginSend, endSend, joinParty, leaveParty, party, pollParty, resumeParty, withMentions, sendCount, type GroupUser, type PartyMember } from "./lark-party.ts";

export const LARK_SPEC = { value: ["to", "for", "as", "interval", "with", "reply-to", "limit"], bool: ["json", "wide", "once", "as-is", "ask", "keep", "mention-only", "all"], minPos: 1, maxPos: null } as const;
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,200}$/;
const DURATION_RE = /^(\d{1,4})(m|h|d)$/;
const UNIT = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const IDLE_EXIT_MS = 30 * 60_000;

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
    start: ["interval"], serve: ["interval", "once"], status: ["json"], stop: [], hook: [], autostart: [],
    party: ["to", "with", "reply-to", "limit", "json", "as-is", "ask", "keep", "mention-only", "all"],
  };
  if (sub === undefined || allowed[sub] === undefined) throw new Error(L.usage);
  for (const key of parsed.flags.keys()) if (!allowed[sub]!.includes(key)) throw new Error(L.usage);
  if (sub === "hook") return hook(rest, L, env);
  if (process.platform === "win32" && !["list", "status", "unwatch"].includes(sub)) throw new Error(L.windows);
  if (sub === "party") return partyCommand(rest, parsed, L, env);

  switch (sub) {
    case "list": return listWatches(parsed.flags.has("json"), L, env);
    case "status": return status(parsed.flags.has("json"), L, env);
    case "autostart": {
      const arg = rest[0];
      if (rest.length !== 1 || (arg !== "on" && arg !== "off")) throw new Error(L.usage);
      const plan = larkAutostartPlan(env);
      if (plan === null) throw new Error(L.autostartUnsupported);
      if (arg === "on") console.log(L.autostartOn(enableAutostart(plan)));
      else console.log(L.autostartOff(disableAutostart(plan)));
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

/** `ocs lark party …`: a Lark group to work through one issue, each person (and their agent) as themselves. */
async function partyCommand(rest: string[], parsed: Parsed, L: ReturnType<typeof larkMessages>, env: NodeJS.ProcessEnv): Promise<void> {
  const action = rest[0];
  const flag = (name: string) => { const v = parsed.flags.get(name); return typeof v === "string" ? v : undefined; };
  const allowed: Record<string, string[]> = {
    new: ["to", "with", "keep", "all"], join: ["to", "keep", "mention-only", "all"], announce: [], invite: ["with"], leave: [], send: ["reply-to", "as-is", "ask"], read: ["limit"], resume: [], list: ["json"],
  };
  if (action === undefined || allowed[action] === undefined) throw new Error(L.usage);
  for (const key of parsed.flags.keys()) if (!allowed[action]!.includes(key)) throw new Error(L.usage);
  if (action === "list") {
    const p = party(readState(env));
    if (parsed.flags.has("json")) { console.log(JSON.stringify({ members: p.members, sends: p.sends, limit: LOOP_LIMIT })); return; }
    if (p.members.length === 0) { console.log(L.partyNone); return; }
    for (const m of p.members) console.log(memberLine(m, sendCount(p, m), L));
    return;
  }
  const keep = parsed.flags.has("keep");
  const mentionOnly = parsed.flags.has("mention-only");
  const all = parsed.flags.has("all");
  if (all && mentionOnly) throw new Error(L.partyAllMentionOnly);
  if (action !== "new") {
    const chat = rest[1];
    if (rest.length < 2 || chat === undefined || !CHAT_ID_RE.test(chat)) throw new Error(L.usage);
    if (action === "leave") {
      if (rest.length !== 2) throw new Error(L.usage);
      const gone = leaveParty(chat, env);
      console.log(gone === null ? L.partyNotMember(chat) : L.partyLeft(chat));
      if (gone?.keep === true) dropAutostartIfUnused(L, env);
      return;
    }
    if (action === "resume") {
      if (rest.length !== 2) throw new Error(L.usage);
      resumeParty(chat, env);
      console.log(L.partyResumed(chat));
      return;
    }
  }

  const bin = larkCliPath(env);
  if (bin === null) throw new Error(L.noCli);
  const run = larkCliRunner(bin, env);
  const me = (await selfIds(run)).user;
  if (me === undefined) throw new Error(L.partyNoSelf);

  if (action === "new") {
    const title = partyTitle(rest.slice(1).join(" "));
    if (title === "" || partyGroupName(title).length > 60 || title.length + 13 > 60) throw new Error(L.usage);
    const owner = resolveOwner(flag("to"), L, env);
    const invite: GroupUser[] = [];
    for (const who of (flag("with") ?? "").split(/[,，]/).map((s) => s.trim()).filter((s) => s !== "")) {
      const found = await findUser(run, who, L);
      if (found.id === me) continue;
      invite.push(found);
    }
    const created = parseLarkJson(await run(["im", "+chat-create", "--as", "user", "--name", partyGroupName(title), "--type", "private",
      ...(invite.length > 0 ? ["--users", invite.map((u) => u.id).join(",")] : []), "--format", "json"]));
    if (!created.ok) throw new Error(L.partyCreateFailed(created.error.message || created.error.type));
    const chat = String(created.data.chat_id ?? "");
    if (!CHAT_ID_RE.test(chat)) throw new Error(L.partyCreateFailed("no chat_id"));
    const users = await groupUsers(run, chat, L);
    const { member } = joinParty({ chat, owner, cursor: -1, tenant: users.find((u) => u.id === me)?.tenant ?? null, title, keep, all }, env);
    await writeGuide(run, chat, title, L, env);
    console.log(L.partyCreated(title, chat, invite.map((u) => u.name).join(", ") || "-", owner));
    if (typeof created.data.share_link === "string") console.log("  " + created.data.share_link);
    afterJoin(member, L, env);
    await reportPoller(L, env);
    return;
  }

  const chat = rest[1]!;
  if (action === "join") {
    if (rest.length !== 2) throw new Error(L.usage);
    const owner = resolveOwner(flag("to"), L, env);
    const users = await groupUsers(run, chat, L);
    const listed = parseLarkJson(await run(["im", "+chat-messages-list", "--chat-id", chat, "--as", "user", "--order", "desc", "--page-size", "1", "--no-reactions", "--format", "json"]));
    if (!listed.ok) throw new Error(L.lookupFailed(chat, listed.error.message || listed.error.type));
    const top = Number(((listed.data.messages as LarkMessage[] | undefined) ?? [])[0]?.message_position);
    const { member, previous } = joinParty({ chat, owner, cursor: Number.isFinite(top) ? top : -1, tenant: users.find((u) => u.id === me)?.tenant ?? null, keep, mentionOnly, all }, env);
    if (previous !== null) console.error(L.partyTakenOver(previous));
    console.error(L.partyJoined(chat, member.owner, member.keep === true, member.mentionOnly === true, member.all === true));
    afterJoin(member, L, env);
    await reportPoller(L, env);
    return;
  }

  if (action === "announce") {
    if (rest.length !== 2) throw new Error(L.usage);
    const info = parseLarkJson(await run(["im", "chats", "get", "--as", "user", "--params", JSON.stringify({ chat_id: chat }), "--format", "json"]));
    if (!info.ok) throw new Error(L.lookupFailed(chat, info.error.message || info.error.type));
    const name = String(info.data.name ?? "");
    const title = partyTitle(name) || chat;
    if (name !== partyGroupName(title)) {
      const renamed = parseLarkJson(await run(["im", "+chat-update", "--as", "user", "--chat-id", chat, "--name", partyGroupName(title), "--format", "json"]));
      console.error(renamed.ok ? L.partyRenamed(partyGroupName(title)) : L.partyRenameFailed(renamed.error.message || renamed.error.type));
    }
    await writeGuide(run, chat, title, L, env);
    return;
  }

  if (action === "invite") {
    if (rest.length !== 2) throw new Error(L.usage);
    const invite: GroupUser[] = [];
    for (const who of (flag("with") ?? "").split(/[,，]/).map((s) => s.trim()).filter((s) => s !== "")) {
      const found = await findUser(run, who, L);
      if (found.id !== me) invite.push(found);
    }
    if (invite.length === 0) throw new Error(L.usage);
    const added = parseLarkJson(await run(["im", "chat.members", "create", "--as", "user", "--params", JSON.stringify({ chat_id: chat, member_id_type: "open_id" }),
      "--data", JSON.stringify({ id_list: invite.map((u) => u.id) }), "--format", "json"]));
    if (!added.ok) throw new Error(L.partyInviteFailed(added.error.message || added.error.type));
    const invalid = [...((added.data.invalid_id_list as string[] | undefined) ?? []), ...((added.data.not_existed_id_list as string[] | undefined) ?? [])];
    console.log(L.partyInvited(invite.filter((u) => !invalid.includes(u.id)).map((u) => u.name).join(", ") || "-", chat));
    if (invalid.length > 0) console.error(L.partyInviteFailed(invalid.join(", ")));
    return;
  }

  if (action === "read") {
    if (rest.length !== 2) throw new Error(L.usage);
    const limit = Number(flag("limit") ?? "20");
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error(L.usage);
    const listed = parseLarkJson(await run(["im", "+chat-messages-list", "--chat-id", chat, "--as", "user", "--order", "desc", "--page-size", String(limit), "--no-reactions", "--format", "json"]));
    if (!listed.ok) throw new Error(L.lookupFailed(chat, listed.error.message || listed.error.type));
    console.log(L.partyReadHeader);
    for (const m of ((listed.data.messages as LarkMessage[] | undefined) ?? []).slice().reverse()) {
      if (m.deleted === true || m.msg_type === "system" || m.sender?.id === undefined) continue;
      const who = (m.sender?.name || m.sender?.id || "?") + (m.sender?.id === me ? L.partyYou : "");
      const lines = (m.content ?? "").split("\n");
      console.log("[" + String(m.create_time ?? "") + "] " + who + " (" + String(m.message_id) + (m.reply_to ? " ↩ " + m.reply_to : "") + "):");
      for (const line of lines) console.log("> " + line);
    }
    return;
  }

  // send
  if (rest.length < 3) throw new Error(L.usage);
  if (!party(readState(env)).members.some((m) => m.chat === chat)) throw new Error(L.partyNotMember(chat));
  const replyTo = flag("reply-to");
  if (replyTo !== undefined && !MESSAGE_ID_RE.test(replyTo)) throw new Error(L.badMessageId(replyTo));
  const words = rest.slice(2);
  const body = words.length === 1 && words[0] === "-" ? readFileSync(0, "utf8").replace(/\n+$/, "") : words.join(" ");
  if (body.trim() === "") throw new Error(L.usage);
  const converted = withMentions(body, await groupUsers(run, chat, L));
  if (!converted.ok) throw new Error(L.partyAmbiguous(converted.name, converted.candidates.map((u) => u.name + " " + u.id).join(", ")));
  if (converted.unknown.length > 0) console.error(L.partyUnknownNames(converted.unknown.join(", ")));
  if (!parsed.flags.has("as-is")) {
    const slop = await slopHits(body, env);
    if (slop !== null && slop.length > 0) { console.error(L.partySlop(slop.join("\n"))); process.exitCode = 4; return; }
  }
  const budget = beginSend(chat, env);
  if (!budget.ok) { console.error(L.partyPaused(budget.count, LOOP_LIMIT, chat)); process.exitCode = 1; return; }
  const content = JSON.stringify({ text: converted.text });
  const args = replyTo !== undefined
    ? ["im", "+messages-reply", "--as", "user", "--message-id", replyTo, "--msg-type", "text", "--content", content, "--format", "json"]
    : ["im", "+messages-send", "--as", "user", "--chat-id", chat, "--msg-type", "text", "--content", content, "--format", "json"];
  const raw = await run(args);
  const result = parseLarkJson(raw);
  const id = result.ok ? String(result.data.message_id ?? "") : "";
  if (result.ok && MESSAGE_ID_RE.test(id)) {
    endSend(chat, { id }, env);
    console.log(L.partySent(id, converted.mentioned.map((u) => u.name).join(", ")));
    if (parsed.flags.has("ask")) {
      const owner = party(readState(env)).members.find((m) => m.chat === chat)?.owner;
      if (owner !== undefined) {
        updateState(env, (state) => { const p = party(state); p.asks = [...p.asks.filter((a) => a.id !== id), { chat, id, owner, at: Date.now(), text: body }].slice(-50); });
        console.log(L.partyAsked(id));
      }
    }
    await reportPoller(L, env);
    return;
  }
  // Timed out or no id: it may have gone out. Keep the budget spent and never resend.
  endSend(chat, raw.code === null || result.ok ? "unknown" : "failed", env);
  console.error(L.sendFailed + " " + (result.ok ? "no message_id" : result.error.message || result.error.type));
  process.exitCode = raw.code === null ? 3 : 1;
}

/** How to take part: the group announcement (one text block per line; the page block id is the chat id).
 * Without the announcement scopes, a pinned message instead. A CJK title gets the Chinese steps. */
async function writeGuide(run: LarkRun, chat: string, title: string, L: ReturnType<typeof larkMessages>, env: NodeJS.ProcessEnv): Promise<void> {
  const guideText = larkMessages("zh").partyGuide(title, chat);
  const existing = parseLarkJson(await run(["api", "GET", "/open-apis/docx/v1/chats/" + chat + "/announcement/blocks", "--as", "user"]));
  const firstLine = guideText.split("\n")[0]!.replace(/^## /, "");
  type Run = { elements?: Array<{ text_run?: { content?: string } }> };
  if (existing.ok && ((existing.data.items as Array<{ text?: Run; heading2?: Run }> | undefined) ?? [])
    .some((b) => (b.heading2 ?? b.text)?.elements?.[0]?.text_run?.content === firstLine)) { console.error(L.partyAnnounced); return; }
  // "## " lines become headings, "· " bullets, "1. " numbered steps; plain text blocks if the rich ones are refused.
  const block = (line: string, rich: boolean) => {
    const el = (content: string) => ({ elements: [{ text_run: { content: content === "" ? " " : content } }] });
    if (rich && line.startsWith("## ")) return { block_type: 4, heading2: el(line.slice(3)) };
    if (rich && line.startsWith("· ")) return { block_type: 12, bullet: el(line.slice(2)) };
    if (rich && /^\d+\. /.test(line)) return { block_type: 13, ordered: el(line.replace(/^\d+\. /, "")) };
    return { block_type: 2, text: el(line) };
  };
  const post = async (rich: boolean) => parseLarkJson(await run(["api", "POST", "/open-apis/docx/v1/chats/" + chat + "/announcement/blocks/" + chat + "/children",
    "--as", "user", "--data", JSON.stringify({ children: guideText.split("\n").map((l) => block(l, rich)), index: 0 })]));
  let announced = await post(true);
  if (!announced.ok) announced = await post(false);
  if (announced.ok) {
    console.error(L.partyAnnounced);
    // Tell the group, and keep it at the top: the announcement itself when allowed, else this message pinned.
    const top = parseLarkJson(await run(["api", "POST", "/open-apis/im/v1/chats/" + chat + "/top_notice/put_top_notice", "--as", "user",
      "--data", JSON.stringify({ chat_top_notice: [{ action_type: "2" }] })]));
    const notice = parseLarkJson(await run(["im", "+messages-send", "--as", "user", "--chat-id", chat, "--msg-type", "text",
      "--content", JSON.stringify({ text: larkMessages("zh").partyNotice }), "--format", "json"]));
    if (notice.ok && MESSAGE_ID_RE.test(String(notice.data.message_id ?? ""))) {
      const id = String(notice.data.message_id);
      endSendRecordMine(id, chat, env);
      if (!top.ok) {
        const pin = parseLarkJson(await run(["im", "pins", "create", "--as", "user", "--data", JSON.stringify({ message_id: id }), "--format", "json"]));
        if (!pin.ok) console.error(L.partyPinFailed(pin.error.message || pin.error.type));
      }
    }
  } else {
    console.error(L.partyAnnounceFailed(announced.error.message || announced.error.type));
    const guide = parseLarkJson(await run(["im", "+messages-send", "--as", "user", "--chat-id", chat, "--msg-type", "text", "--content", JSON.stringify({ text: guideText }), "--format", "json"]));
    if (guide.ok && MESSAGE_ID_RE.test(String(guide.data.message_id ?? ""))) {
      const id = String(guide.data.message_id);
      endSendRecordMine(id, chat, env);
      const pin = parseLarkJson(await run(["im", "pins", "create", "--as", "user", "--data", JSON.stringify({ message_id: id }), "--format", "json"]));
      if (!pin.ok) console.error(L.partyPinFailed(pin.error.message || pin.error.type));
    } else console.error(L.partyGuideFailed);
  }
}

/** The stop-slop-zh checker (github.com/leeguooooo/stop-slop-zh), when installed, on a Chinese message before it goes
 * to colleagues: AI-sounding wording comes back to the agent to rewrite. null when the checker is absent or fails. */
export async function slopHits(text: string, env: NodeJS.ProcessEnv): Promise<string[] | null> {
  if (!/[\u3400-\u9fff]/.test(text)) return null;
  const bin = env.OCS_STOP_SLOP ?? "stop-slop";
  if (bin === "off") return null;
  const path = larkDir(env) + "/slop-" + String(process.pid) + ".txt";
  try {
    mkdirSync(larkDir(env), { recursive: true });
    writeFileSync(path, text);
    const out = await new Promise<string | null>((resolve) => {
      let buf = "";
      const child = spawn(bin, ["detect", path, "--json"], { stdio: ["ignore", "pipe", "ignore"] });
      const timer = setTimeout(() => { child.kill(); resolve(null); }, 10_000);
      child.stdout.on("data", (d: Buffer) => { buf += d.toString(); });
      child.on("error", () => { clearTimeout(timer); resolve(null); });
      child.on("close", (code) => { clearTimeout(timer); resolve(code === 0 ? buf : null); });
    });
    if (out === null) return null;
    const items = (JSON.parse(out) as { items?: Array<{ level?: string; rule?: string; name?: string; hits?: Array<{ excerpt?: string }> }> }).items ?? [];
    return items.filter((i) => (i.level === "A" || i.level === "B") && (i.hits?.length ?? 0) > 0)
      .flatMap((i) => i.hits!.map((h) => "· " + String(i.name) + "：" + String(h.excerpt ?? "").replace(/\s+/g, " ")));
  } catch { return null; } finally { try { unlinkSync(path); } catch { /* gone */ } }
}

function endSendRecordMine(id: string, chat: string, env: NodeJS.ProcessEnv): void {
  updateState(env, (state) => { const p = party(state); p.mine = [...p.mine, id].slice(-2000); });
  void chat;
}

async function groupUsers(run: LarkRun, chat: string, L: ReturnType<typeof larkMessages>): Promise<Array<GroupUser & { tenant: string | null }>> {
  const users: Array<GroupUser & { tenant: string | null }> = [];
  let token = "";
  for (let page = 0; page < 10; page++) {
    const params: Record<string, unknown> = { chat_id: chat, member_id_type: "open_id", page_size: 100, ...(token !== "" ? { page_token: token } : {}) };
    const r = parseLarkJson(await run(["im", "chat.members", "get", "--as", "user", "--params", JSON.stringify(params), "--format", "json"]));
    if (!r.ok) throw new Error(L.lookupFailed(chat, r.error.message || r.error.type));
    for (const item of (r.data.items as Array<{ member_id?: string; name?: string; tenant_key?: string }> | undefined) ?? []) {
      if (typeof item.member_id === "string" && typeof item.name === "string") users.push({ id: item.member_id, name: item.name, tenant: item.tenant_key ?? null });
    }
    token = typeof r.data.page_token === "string" ? r.data.page_token : "";
    if (r.data.has_more !== true || token === "") break;
  }
  return users;
}

/** A colleague by exact name (or an ou_ id): exactly one match, else refuse with the candidates. */
async function findUser(run: LarkRun, who: string, L: ReturnType<typeof larkMessages>): Promise<GroupUser> {
  if (/^ou_[A-Za-z0-9]{6,64}$/.test(who)) return { id: who, name: who };
  const r = parseLarkJson(await run(["contact", "+search-user", "--as", "user", "--query", who, "--format", "json"]));
  if (!r.ok) throw new Error(L.lookupFailed(who, r.error.message || r.error.type));
  const users = ((r.data.users as Array<{ open_id?: string; localized_name?: string; name?: string; email?: string; enterprise_email?: string }> | undefined) ?? [])
    .map((u) => ({ id: String(u.open_id ?? ""), name: String(u.localized_name ?? u.name ?? ""), mail: String(u.enterprise_email || u.email || "") }))
    .filter((u) => u.id !== "");
  const exact = users.filter((u) => u.name.toLowerCase() === who.toLowerCase() || u.mail.toLowerCase() === who.toLowerCase() || u.mail.toLowerCase().split("@")[0] === who.toLowerCase());
  if (exact.length === 1) return { id: exact[0]!.id, name: exact[0]!.name };
  throw new Error(L.partyWho(who, (exact.length > 1 ? exact : users).slice(0, 8).map((u) => u.name + (u.mail ? " <" + u.mail + ">" : "") + " " + u.id).join("; ") || "-"));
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
  for (const w of watches) {
    console.log([w.id, w.as, w.chat, w.thread ?? "-", "→ " + w.owner, "until " + new Date(w.expires).toLocaleString(),
      w.chatWide ? "wide" : "", w.replies.length > 0 ? w.replies.length + " repl." : ""].filter((s) => s !== "").join("  "));
  }
}

interface PollerRecord { pid: number; interval: number; started: number; lastPoll?: number; lastError?: string; code?: string }

/** Which ocs build this process runs (path + mtime): a poller started before `ocs upgrade` is replaced on the next start. */
function codeStamp(): string {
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

async function status(json: boolean, L: ReturnType<typeof larkMessages>, env: NodeJS.ProcessEnv): Promise<void> {
  const poller = readPoller(env);
  const state = readState(env);
  const live = state.watches.filter((w) => w.expires > Date.now());
  const p = party(state);
  const plan = larkAutostartPlan(env);
  const autostart = plan === null ? null : autostartState(plan);
  const owners = [...new Set([...live.map((w) => w.owner), ...p.members.map((m) => m.owner)])];
  const running = owners.length === 0 ? new Set<string>() : await liveAddresses(env);
  // Only local session addresses: name@peer, the agy / cursor receivers are not in `ocs who`'s local list.
  const missing = owners.filter((o) => running !== null && !o.includes("@") && !["agy", "cursor"].includes(o.toLowerCase()) && !running.has(o.toLowerCase()));
  const parked = state.parked ?? {};
  if (json) {
    console.log(JSON.stringify({ poller, watches: live.length, autostart, members: p.members, sends: p.sends, limit: LOOP_LIMIT,
      notRunning: running === null ? null : missing, parked }));
    return;
  }
  console.log(poller === null ? L.pollerOff : L.pollerUp(poller.pid) + (poller.lastError ? " — " + poller.lastError : ""));
  const kept = p.members.some((m) => m.keep === true);
  if (autostart !== null && (autostart !== "off" || kept)) console.log(L.statusAutostart(autostart, kept));
  console.log(live.length === 0 ? L.none : "ocs lark: " + live.length + " watched message(s)");
  for (const m of p.members) console.log(memberLine(m, sendCount(p, m), L));
  if (running === null && owners.length > 0) console.log(L.statusWhoFailed);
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
  };
  return autostartPlan(platform, selfCommand(), env, home, service);
}

function memberLine(m: PartyMember, sends: number, L: ReturnType<typeof larkMessages>): string {
  return [m.chat, m.title ?? "", "→ " + m.owner, m.all === true ? L.partyAllMode : m.mentionOnly === true ? L.partyMentionOnly : "", m.keep === true ? L.partyKeep : L.partyActive(new Date(m.active).toLocaleString()),
    sends >= LOOP_LIMIT ? L.partyLoopPaused(LOOP_LIMIT, m.all === true) : L.partyLoop(sends, LOOP_LIMIT)].filter((s) => s !== "").join("  ");
}

/** After party new/join: keep a --keep membership's poller alive across logins, flag duplicate watches. */
function afterJoin(member: PartyMember, L: ReturnType<typeof larkMessages>, env: NodeJS.ProcessEnv): void {
  if (member.keep === true) {
    const plan = larkAutostartPlan(env);
    if (plan === null) console.error(L.autostartUnsupported);
    else if (autostartState(plan) !== "on") {
      mkdirSync(larkDir(env), { recursive: true, mode: 0o700 });
      closeSync(openSync(pollerLogPath(env), "a", 0o600)); // launchd would create it world-readable
      console.error(L.autostartOn(enableAutostart(plan)));
    }
  }
  if (member.all === true) {
    // Any watch on the same chat would wake the session a second time (a --wide one for every message).
    const dupes = readState(env).watches.filter((w) => w.chat === member.chat && w.expires > Date.now()).map((w) => w.id);
    if (dupes.length > 0) console.error(L.partyWideDupes(dupes));
  }
}

/** The login item exists only while a --keep membership does. */
function dropAutostartIfUnused(L: ReturnType<typeof larkMessages>, env: NodeJS.ProcessEnv): void {
  if (party(readState(env)).members.some((m) => m.keep === true)) return;
  const plan = larkAutostartPlan(env);
  if (plan === null || autostartState(plan) === "off") return;
  console.error(L.autostartOff(disableAutostart(plan)));
}

/** Lower-cased addresses `ocs who` lists as live (ids, names, workspace aliases); null when it could not tell. */
async function liveAddresses(env: NodeJS.ProcessEnv): Promise<Set<string> | null> {
  const [command, ...args] = selfCommand();
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const child = spawn(command!, [...args, "who", "--json"], { env: larkEnvironment(env), stdio: ["ignore", "pipe", "ignore"] });
    const finish = (value: Set<string> | null) => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { child.kill("SIGTERM"); finish(null); }, 30_000);
    child.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) return finish(null);
      try {
        const entries = (JSON.parse(out) as { entries?: Array<Record<string, unknown>> }).entries ?? [];
        const set = new Set<string>();
        for (const e of entries) for (const key of ["id", "name", "workspaceAlias", "address"]) if (typeof e[key] === "string") set.add((e[key] as string).toLowerCase());
        finish(set);
      } catch { finish(null); }
    });
  });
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
export async function ensurePoller(interval: number, env: NodeJS.ProcessEnv): Promise<number | null> {
  const running = readPoller(env);
  if (running !== null && running.code === codeStamp()) return running.pid;
  if (running !== null) {
    // An older build (e.g. still running after ocs upgrade) would ignore what the new one stored: replace it.
    try { process.kill(running.pid, "SIGTERM"); } catch { /* already gone */ }
    const until = Date.now() + 15_000;
    while (Date.now() < until && readPoller(env) !== null) await new Promise((r) => setTimeout(r, 100));
    if (readPoller(env) !== null) return running.pid;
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
  // "Typing" on a message once its agent has it: the sender sees it is being looked at. Not when the wake
  // was parked (no live session): nobody is looking. Deliveries and reactions run one at a time.
  let lastParked = false;
  const deliver = (owner: string, text: string) => runDm(owner, text, clean, (wake) => { lastParked = wake === "parked"; });
  const react = async (messageId: string, as: LarkIdentity) => {
    if (lastParked) return;
    const r = parseLarkJson(await run(["im", "reactions", "create", "--as", as, "--params", JSON.stringify({ message_id: messageId }),
      "--data", JSON.stringify({ reaction_type: { emoji_type: "Typing" } }), "--format", "json"]));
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
          env, run, now: Date.now, log: stamp, selfUser: ids.user, react: (id) => react(id, "user"),
          text: { mentioned: L.partyMentioned, replied: L.partyReplied, wrote: L.partyWrote, readFirst: L.partyReadFirst, answer: L.partyAnswer, silent: L.partySilent, only: L.partyOnly, quoted: L.quoted, decided: L.partyDecided },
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
