// `ocs lark party …` (docs/party.md): the agent party commands.
//
// Agent party is an add-on to ocs, kept in src/party/. It builds on the core library (../lark.ts for
// lark-cli, state and polling primitives, ../lan-autostart.ts for the login item) and never imports the
// core command layer (../lark-cli.ts); what it needs from there comes in as PartyCore.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import type { Lang } from "../i18n.ts";
import { larkMessages } from "../i18n-lark.ts";
import { autostartState, disableAutostart, enableAutostart, type AutostartPlan } from "../lan-autostart.ts";
import {
  CHAT_ID_RE, MESSAGE_ID_RE, larkCliPath, larkCliRunner, larkDir, parseLarkJson, pollerLogPath, readState, updateState,
  isExternalChatError, larkExtRunner,
  type LarkMessage, type LarkRun,
} from "../lark.ts";
import { partyMessages, type PartyMessages } from "./i18n.ts";
import {
  ASK_PENDING, LOOP_LIMIT, reactionProblem, unmarkDroppedAsk, beginSend, commitmentHits, selfNameHits, endSend, joinParty, leaveParty, party, partyGroupName, partyTitle, resumeParty, sendCount, withMentions,
  type GroupUser, type PartyMember, type PartyNoteText,
} from "./party.ts";

type Text = ReturnType<typeof larkMessages> & PartyMessages;
export interface Parsed { positional: string[]; flags: Map<string, string | true> }

/** What the party commands need from the ocs lark command layer. */
export interface PartyCore {
  /** --to, or this session's stable short id. */
  resolveOwner: (explicit: string | undefined) => string;
  /** The logged-in user's open_id (lark-cli auth status). */
  selfUser: (run: LarkRun) => Promise<string | undefined>;
  /** Make sure the poller runs and say so. */
  reportPoller: () => Promise<void>;
  /** The poller's login item for this OCS_HOME; null when the platform has none. */
  autostartPlan: () => AutostartPlan | null;
}

/** Wake-note wording for pollParty. */
export function partyNoteText(lang: Lang): PartyNoteText {
  const P = partyMessages(lang);
  return { mentioned: P.partyMentioned, replied: P.partyReplied, wrote: P.partyWrote, readFirst: P.partyReadFirst, answer: P.partyAnswer,
    silent: P.partySilent, only: P.partyOnly, quoted: larkMessages(lang).quoted, decided: P.partyDecided,
    batch: P.partyBatch, item: P.partyItem, more: P.partyMore };
}

/** `ocs lark party …`: a Lark group to work through one issue, each person (and their agent) as themselves. */
export async function partyCommand(rest: string[], parsed: Parsed, lang: Lang, env: NodeJS.ProcessEnv, core: PartyCore): Promise<void> {
  const L: Text = { ...larkMessages(lang), ...partyMessages(lang) };
  const action = rest[0];
  const flag = (name: string) => { const v = parsed.flags.get(name); return typeof v === "string" ? v : undefined; };
  const allowed: Record<string, string[]> = {
    new: ["to", "with", "keep", "all", "reaction"], join: ["to", "keep", "mention-only", "all", "reaction"], announce: [], invite: ["with"], leave: [], send: ["reply-to", "as-is", "ask"], read: ["limit"], resume: [], list: ["json"],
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
  const reaction = flag("reaction");
  if (reaction !== undefined) checkReaction(reaction, L);
  if (action !== "new") {
    const chat = rest[1];
    if (rest.length < 2 || chat === undefined || !CHAT_ID_RE.test(chat)) throw new Error(L.usage);
    if (action === "leave") {
      if (rest.length !== 2) throw new Error(L.usage);
      const gone = leaveParty(chat, env);
      console.log(gone === null ? L.partyNotMember(chat) : L.partyLeft(chat));
      if (gone?.keep === true) dropAutostartIfUnused(L, env, core);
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
  const me = await core.selfUser(run);
  if (me === undefined) throw new Error(L.partyNoSelf);

  if (action === "new") {
    const title = partyTitle(rest.slice(1).join(" "));
    if (title === "" || partyGroupName(title).length > 60 || title.length + 13 > 60) throw new Error(L.usage);
    const owner = core.resolveOwner(flag("to"));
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
    const { member } = joinParty({ chat, owner, cursor: -1, tenant: users.find((u) => u.id === me)?.tenant ?? null, title, keep, all, reaction }, env);
    await writeGuide(run, chat, title, L, env);
    console.log(L.partyCreated(title, chat, invite.map((u) => u.name).join(", ") || "-", owner));
    if (typeof created.data.share_link === "string") console.log("  " + created.data.share_link);
    afterJoin(member, L, env, core);
    await core.reportPoller();
    return;
  }

  const chat = rest[1]!;
  if (action === "join") {
    if (rest.length !== 2) throw new Error(L.usage);
    const owner = core.resolveOwner(flag("to"));
    const users = await groupUsers(run, chat, L);
    const listed = parseLarkJson(await run(["im", "+chat-messages-list", "--chat-id", chat, "--as", "user", "--order", "desc", "--page-size", "1", "--no-reactions", "--format", "json"]));
    if (!listed.ok) throw new Error(L.lookupFailed(chat, listed.error.message || listed.error.type));
    const top = Number(((listed.data.messages as LarkMessage[] | undefined) ?? [])[0]?.message_position);
    const { member, previous } = joinParty({ chat, owner, cursor: Number.isFinite(top) ? top : -1, tenant: users.find((u) => u.id === me)?.tenant ?? null, keep, mentionOnly, all, reaction }, env);
    if (previous !== null) console.error(L.partyTakenOver(previous));
    console.error(L.partyJoined(chat, member.owner, member.keep === true, member.mentionOnly === true, member.all === true));
    afterJoin(member, L, env, core);
    await core.reportPoller();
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
  const users = await groupUsers(run, chat, L);
  const converted = withMentions(body, users);
  if (!converted.ok) throw new Error(L.partyAmbiguous(converted.name, converted.candidates.map((u) => u.name + " " + u.id).join(", ")));
  if (converted.unknown.length > 0) console.error(L.partyUnknownNames(converted.unknown.join(", ")));
  const approvedReply = replyTo !== undefined && party(readState(env)).approved.includes(replyTo);
  if (!parsed.flags.has("as-is")) {
    const refusals = sendRefusals(body, { ask: parsed.flags.has("ask"), approved: approvedReply, slop: await slopHits(body, env), names: await selfNames(run, me, users) }, L);
    if (refusals.length > 0) { console.error(refusals.join("\n")); process.exitCode = 4; return; }
  }
  const budget = beginSend(chat, env);
  if (!budget.ok) { console.error(L.partyPaused(budget.count, LOOP_LIMIT, chat)); process.exitCode = 1; return; }
  const content = JSON.stringify({ text: converted.text });
  const args = replyTo !== undefined
    ? ["im", "+messages-reply", "--as", "user", "--message-id", replyTo, "--msg-type", "text", "--content", content, "--format", "json"]
    : ["im", "+messages-send", "--as", "user", "--chat-id", chat, "--msg-type", "text", "--content", content, "--format", "json"];
  const raw = await run(args);
  let result = parseLarkJson(raw);
  let id = result.ok ? String(result.data.message_id ?? "") : "";
  let ext: ExtSent | null = null;
  let extUnknown = false;
  // External person/group: the open API refuses it (230038/230027/232033). Fall back to lark-cli-ext
  // (the external-send plugin: sends through the Lark web gateway using the local Chrome login). From 0.2.0
  // it turns <at> tags into real mentions and threads --reply-to; an older one reads neither (#139), so it gets
  // plain "@name" text and the output says nobody was notified / not threaded. The version is asked first
  // (nothing is sent); a send is never retried with other flags.
  if (!result.ok && isExternalChatError(result)) {
    const runExt = larkExtRunner(env);
    if (runExt === null) console.error(L.partyExtMissing);
    else {
      const rich = extSupportsMentions((await runExt(["--version"])).stdout);
      const raw = await runExt(rich
        ? ["send-chat", "--chat", chat, "--text", converted.text, ...(replyTo !== undefined ? ["--reply-to", replyTo] : []), "--as", "user"]
        : ["send-chat", "--chat", chat, "--text", converted.plain, "--as", "user"]);
      const sent = parseLarkJson(raw);
      if (sent.ok) { result = sent; id = String(sent.data.message_id ?? "unknown"); ext = extOutcome(raw.stdout, rich, converted.mentioned, replyTo); }
      else {
        // Only an explicit {"ok":false} means it was not sent; a timeout or a crash may have sent it.
        extUnknown = raw.code === null || !/"ok"\s*:\s*false/.test(raw.stdout);
        const said = /"error"\s*:\s*"([^"]{1,300})"/.exec(raw.stdout)?.[1];
        console.error(extUnknown ? L.partyExtUnknown(said ?? (sent.error.message || sent.error.type)) : L.partyExtFailed(said ?? (sent.error.message || sent.error.type)));
      }
    }
  }
  const viaExt = ext !== null;
  if (result.ok && (MESSAGE_ID_RE.test(id) || viaExt)) {
    endSend(chat, { id }, env);
    // An approval covers one reply that carries it out, not every later reply to the same message.
    if (approvedReply) updateState(env, (state) => { const p = party(state); p.approved = p.approved.filter((x) => x !== replyTo); });
    console.log(ext !== null ? L.partySentExt(id, ext)
      : L.partySent(id, converted.mentioned.map((u) => u.name).join(", ")));
    if (parsed.flags.has("ask")) {
      const owner = party(readState(env)).members.find((m) => m.chat === chat)?.owner;
      if (owner !== undefined) {
        const evicted = updateState(env, (state) => {
          const p = party(state);
          const all = [...p.asks.filter((a) => a.id !== id), { chat, id, owner, at: Date.now(), text: body }];
          p.asks = all.slice(-50);
          return all.slice(0, -50);
        });
        for (const a of evicted) await unmarkDroppedAsk(run, me, a.id);
        // Show the group it waits for the user: a reaction in neither the yes nor the no set. Best effort, never retried.
        const marked = MESSAGE_ID_RE.test(id) && parseLarkJson(await run(["im", "reactions", "create", "--as", "user", "--params", JSON.stringify({ message_id: id }),
          "--data", JSON.stringify({ reaction_type: { emoji_type: ASK_PENDING } }), "--format", "json"])).ok;
        console.log(L.partyAsked(id, marked));
      }
    }
    await core.reportPoller();
    return;
  }
  // Timed out or no id: it may have gone out. Keep the budget spent and never resend.
  const unknown = raw.code === null || result.ok || extUnknown;
  endSend(chat, unknown ? "unknown" : "failed", env);
  if (!extUnknown) console.error(L.sendFailed + " " + (result.ok ? "no message_id" : result.error.message || result.error.type));
  process.exitCode = unknown ? 3 : 1;
}

/** How to take part: the group announcement (one text block per line; the page block id is the chat id).
 * Without the announcement scopes, a pinned message instead. A CJK title gets the Chinese steps. */
async function writeGuide(run: LarkRun, chat: string, title: string, L: Text, env: NodeJS.ProcessEnv): Promise<void> {
  const guideText = partyMessages("zh").partyGuide(title, chat);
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
      "--content", JSON.stringify({ text: partyMessages("zh").partyNotice }), "--format", "json"]));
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

/** Why `party send` (without --as-is) will not send `body`, every reason at once so the agent rewrites once: stop-slop
 * hits, the user's own name (#130), and wording that commits the user (#129) unless it is an --ask or a reply to an
 * ask the user approved. Empty: send. */
export function sendRefusals(body: string, o: { ask: boolean; approved: boolean; slop: string[] | null; names: ReadonlyArray<string> }, L: PartyMessages): string[] {
  const refusals: string[] = [];
  if (o.slop !== null && o.slop.length > 0) refusals.push(L.partySlop(o.slop.join("\n")));
  const named = selfNameHits(body, o.names);
  if (named.length > 0) refusals.push(L.partyThirdPerson(named.join(", ")));
  if (!o.ask && !o.approved) {
    const commits = commitmentHits(body);
    if (commits.length > 0) refusals.push(L.partyCommit(commits.map((c) => "· " + c).join("\n")));
  }
  return refusals;
}

/** The user's own names, for the third-person check: their name in this group, plus their contact names when the
 * lookup works (a failed lookup only narrows the check, it never blocks a send). */
async function selfNames(run: LarkRun, me: string, users: ReadonlyArray<GroupUser>): Promise<string[]> {
  const names = users.filter((u) => u.id === me).map((u) => u.name);
  try {
    const r = parseLarkJson(await run(["contact", "+get-user", "--as", "user", "--format", "json"]));
    const u = r.ok ? (r.data.user as Record<string, unknown> | undefined) : undefined;
    if (u !== undefined && u.open_id === me) {
      for (const k of ["name", "en_name", "nickname"]) if (typeof u[k] === "string") names.push(u[k] as string);
      const mail = typeof u.enterprise_email === "string" ? u.enterprise_email : typeof u.email === "string" ? u.email : "";
      const local = mail.split("@")[0] ?? "";
      if (/^[A-Za-z][A-Za-z0-9._-]{2,}$/.test(local)) names.push(local);
    }
  } catch { /* group name only */ }
  return [...new Set(names.map((n) => n.trim()).filter((n) => n !== ""))];
}

function endSendRecordMine(id: string, chat: string, env: NodeJS.ProcessEnv): void {
  updateState(env, (state) => { const p = party(state); p.mine = [...p.mine, id].slice(-2000); });
  void chat;
}

async function groupUsers(run: LarkRun, chat: string, L: Text): Promise<Array<GroupUser & { tenant: string | null }>> {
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
async function findUser(run: LarkRun, who: string, L: Text): Promise<GroupUser> {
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

/** One line per group for `party list` and `ocs lark status`. */
/** What a lark-cli-ext send did about mentions and the reply target, as far as its output shows (#139). */
export interface ExtSent {
  /** Names lark-cli-ext reports as real mentions. */
  mentioned: string[];
  /** Names asked for but not reported: plain text (old lark-cli-ext) or unconfirmed. */
  missed: string[];
  /** The old lark-cli-ext: it reads no <at> tags, so the missed names are certainly plain text. */
  plain: boolean;
  /** --reply-to that is not shown as threaded. */
  unthreaded?: string;
}

/** lark-cli-ext 0.2.0+ reads <at> tags and takes --reply-to; `--version` prints {"ok":true,"version":"x.y.z"}. Unknown = no. */
export function extSupportsMentions(versionOutput: string): boolean {
  const m = /"version"\s*:\s*"(\d+)\.(\d+)\./.exec(versionOutput);
  return m !== null && (Number(m[1]) > 0 || Number(m[2]) >= 2);
}

/** Read a successful lark-cli-ext send: 0.2.0+ lists real mentions and the reply target at the top level. It refuses
 * (sends nothing) when an <at> tag does not resolve; still, a name it does not report back is called unconfirmed,
 * never claimed. */
export function extOutcome(stdout: string, rich: boolean, asked: ReadonlyArray<GroupUser>, replyTo: string | undefined): ExtSent {
  let out: { mentions?: unknown; reply?: { parentId?: unknown } | null } = {};
  try { out = JSON.parse(stdout.slice(Math.max(0, stdout.indexOf("{")))) as typeof out; } catch { /* nothing reported */ }
  const names = [...new Set(asked.map((u) => u.name))];
  const reported = rich && Array.isArray(out.mentions) ? (out.mentions as Array<{ name?: unknown }>).map((m) => String(m.name ?? "")) : [];
  const lower = new Set(reported.map((n) => n.toLowerCase()));
  // Per person: only a name lark-cli-ext reports back counts; anyone else is named as unconfirmed.
  const mentioned = names.filter((n) => lower.has(n.toLowerCase()));
  const threaded = rich && typeof out.reply === "object" && out.reply !== null && typeof out.reply.parentId === "string" && out.reply.parentId !== "";
  return { mentioned, missed: names.filter((n) => !mentioned.includes(n)), plain: !rich, ...(replyTo !== undefined && !threaded ? { unthreaded: replyTo } : {}) };
}

/** Refuse a hand-off reaction Lark does not have, or one that already means an answer on an ask (#138). */
export function checkReaction(emoji: string, L: Pick<Text, "badReaction" | "answerReaction">): void {
  const problem = reactionProblem(emoji);
  if (problem?.kind === "unknown") throw new Error(L.badReaction(emoji, problem.like));
  if (problem?.kind === "answer") throw new Error(L.answerReaction(emoji));
}

export function memberLine(m: PartyMember, sends: number, L: PartyMessages): string {
  return [m.chat, m.title ?? "", "→ " + m.owner, m.all === true ? L.partyAllMode : m.mentionOnly === true ? L.partyMentionOnly : "",
    m.reaction !== undefined ? L.partyReaction(m.reaction) : "", m.keep === true ? L.partyKeep : L.partyActive(new Date(m.active).toLocaleString()),
    sends >= LOOP_LIMIT ? L.partyLoopPaused(LOOP_LIMIT, m.all === true) : L.partyLoop(sends, LOOP_LIMIT)].filter((s) => s !== "").join("  ");
}

/** After party new/join: keep a --keep membership's poller alive across logins, flag duplicate watches. */
function afterJoin(member: PartyMember, L: Text, env: NodeJS.ProcessEnv, core: PartyCore): void {
  if (member.keep === true) {
    const plan = core.autostartPlan();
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
function dropAutostartIfUnused(L: Text, env: NodeJS.ProcessEnv, core: PartyCore): void {
  if (party(readState(env)).members.some((m) => m.keep === true)) return;
  const plan = core.autostartPlan();
  if (plan === null || autostartState(plan) === "off") return;
  console.error(L.autostartOff(disableAutostart(plan)));
}
