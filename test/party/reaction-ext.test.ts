import { expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handoffReaction, readState, updateState, type LarkMessage, type LarkRun } from "../../src/lark.ts";
import { extSupportsMentions, partyCommand } from "../../src/party/cli.ts";
import { handoffReactions, joinParty, party, pollParty, reactionProblem, verdict, withMentions, type PartyPollDeps } from "../../src/party/party.ts";
import { tempDir, autoCleanupTempDirs } from "../tmp";

autoCleanupTempDirs();

const CHAT = "oc_group0001";
const LEO = "ou_leo000001";
const KARL = "ou_karl00001";
const ZWSP = "\u200b";

// #138: the hand-off reaction is configurable; it must be a Lark emoji_type and never one that answers an ask.
test("hand-off reaction: Lark emoji_types only (case matters), never an answer on an ask", () => {
  expect(reactionProblem("Get")).toBeNull();
  expect(reactionProblem("Typing")).toBeNull();
  expect(reactionProblem("OnIt")).toBeNull();
  expect(reactionProblem("get")).toEqual({ kind: "unknown", like: "Get" });
  expect(reactionProblem("Nope")).toEqual({ kind: "unknown", like: null });
  for (const answer of ["THUMBSUP", "OK", "DONE", "CheckMark", "ThumbsDown", "No", "CrossMark", "OneSecond"]) {
    expect(reactionProblem(answer)).toEqual({ kind: "answer" });
  }
});

test("verdict ignores the hand-off reactions in use, even one that would otherwise read as an answer", () => {
  // OK is refused as a setting; this is the second line of defence (a hand-edited state file).
  expect(verdict([{ emoji: "OK", by: LEO }], LEO)).toBe("yes");
  expect(verdict([{ emoji: "OK", by: LEO }], LEO, new Set(["OK"]))).toBeNull();
  expect(verdict([{ emoji: "OK", by: LEO }, { emoji: "ThumbsDown", by: LEO }], LEO, new Set(["OK"]))).toBe("no");
});

test("global setting, per-group override, and the set verdict ignores", () => {
  const env = { OCS_HOME: tempDir("ocs-reaction-") };
  expect(handoffReaction(readState(env))).toBe("Typing");
  updateState(env, (s) => { s.reaction = "Get"; });
  expect(handoffReaction(readState(env))).toBe("Get");
  updateState(env, (s) => { s.reaction = "garbage"; });
  expect(handoffReaction(readState(env))).toBe("Typing");
  updateState(env, (s) => { s.reaction = "Get"; });
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: null, reaction: "OnIt" }, env);
  expect(party(readState(env)).members[0]!.reaction).toBe("OnIt");
  expect([...handoffReactions(readState(env))].sort()).toEqual(["Get", "OnIt", "Typing"]);
  // Joining again without --reaction drops the group's own one, like the other flags.
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: null }, env);
  expect(party(readState(env)).members[0]!.reaction).toBeUndefined();
});

test("pollParty hands the group's own reaction to react (undefined = the global one)", async () => {
  const env = { OCS_HOME: tempDir("ocs-reaction-") };
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: null, reaction: "Get" }, env);
  const msg = { message_id: "om_m0000001", chat_id: CHAT, content: "@leo look", message_position: "1",
    sender: { id: KARL, name: "karl", sender_type: "user" }, mentions: [{ id: LEO, key: "@_user_1", name: "leo" }] } as unknown as LarkMessage;
  const run: LarkRun = async (args) => {
    if (args[1] === "+chat-messages-list") return { code: 0, stdout: JSON.stringify({ ok: true, data: { messages: [msg] } }), stderr: "" };
    return { code: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: "" };
  };
  const reacted: Array<[string, string | undefined]> = [];
  const deps: PartyPollDeps = {
    env, run, now: () => 1_000_000, log: () => {}, selfUser: LEO,
    text: { mentioned: (s) => "M " + s, replied: (s) => "R " + s, readFirst: "", answer: "", silent: "", only: "", quoted: "" },
    deliver: async () => 0,
    react: async (id, emoji) => { reacted.push([id, emoji]); },
  };
  await pollParty(deps);
  expect(reacted).toEqual([["om_m0000001", "Get"]]);
});

// #139: an external group goes through lark-cli-ext, which does not read <at> tags and has no reply target.
test("withMentions also gives the plain @name text; agent-written tags stay inert there too", () => {
  const users = [{ id: KARL, name: "Luis" }];
  const r = withMentions("@Luis 是这么设计的 @" + KARL + ' <at user_id="ou_x">x</at>', users);
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.text).toContain('<at user_id="' + KARL + '">Luis</at> 是这么设计的');
  expect(r.plain).toBe('@Luis 是这么设计的 @Luis <' + ZWSP + 'at user_id="ou_x">x</' + ZWSP + 'at>');
  expect(r.plain).not.toContain("<at");
});

function fakeLark(extVersion = "0.1.1", extReply = '{"ok":true,"data":{"message_id":"7400000000000000001"}}') {
  const dir = tempDir("ocs-ext-");
  const log = join(dir, "calls.log");
  const extLog = join(dir, "ext.log");
  const members = JSON.stringify({ ok: true, data: { items: [{ member_id: LEO, name: "leo" }, { member_id: KARL, name: "Luis" }] } });
  const refused = JSON.stringify({ ok: false, error: { type: "api_error", message: "external chat", code: 230027 } });
  const cli = join(dir, "lark-cli");
  writeFileSync(cli, [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" >> '" + log + "'",
    'case "$2" in',
    "  chat.members) printf '%s' '" + members + "' ;;",
    "  +messages-reply|+messages-send) printf '%s' '" + refused + "'; exit 1 ;;",
    "  *) printf '%s' '{\"ok\":false,\"error\":{\"type\":\"x\"}}'; exit 1 ;;",
    "esac",
  ].join("\n") + "\n");
  const ext = join(dir, "lark-cli-ext");
  writeFileSync(ext, [
    "#!/bin/sh",
    "if [ \"$1\" = --version ]; then printf '%s' '{\"ok\":true,\"name\":\"lark-cli-ext\",\"version\":\"" + extVersion + "\"}'; exit 0; fi",
    "for a in \"$@\"; do printf '%s\\n' \"$a\" >> '" + extLog + "'; done",
    "printf '%s' '" + extReply + "'",
  ].join("\n") + "\n");
  chmodSync(cli, 0o755);
  chmodSync(ext, 0o755);
  const env = { OCS_HOME: join(dir, "home"), OCS_LARK_CLI: cli, OCS_LARK_EXT: ext, OCS_STOP_SLOP: "off", PATH: "/usr/bin:/bin" };
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: null }, env);
  return { env, log, extLog };
}

async function capture(fn: () => Promise<void>): Promise<{ out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const [log, error] = [console.log, console.error];
  console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { err.push(a.join(" ")); };
  try { await fn(); } finally { console.log = log; console.error = error; }
  return { out: out.join("\n"), err: err.join("\n") };
}

const core = { resolveOwner: () => "claude-aaaa0001", selfUser: async () => LEO, reportPoller: async () => {}, autostartPlan: () => null };

test("external group: plain @name through lark-cli-ext, and the output says nobody was notified and it is not a reply", async () => {
  const { env, extLog } = fakeLark();
  const flags = new Map<string, string | true>([["reply-to", "om_parent0001"], ["as-is", true]]);
  const { out } = await capture(() => partyCommand(["send", CHAT, "@Luis", "是这么设计的"], { positional: [], flags }, "en", env, core));
  const args = readFileSync(extLog, "utf8").split("\n");
  expect(args.slice(0, 5)).toEqual(["send-chat", "--chat", CHAT, "--text", "@Luis 是这么设计的"]);
  expect(readFileSync(extLog, "utf8")).not.toContain("<at");
  expect(out).toContain("through lark-cli-ext");
  expect(out).toContain("@Luis went out as plain text, nobody was notified (lark-cli-ext before 0.2.0");
  expect(out).toContain("not threaded under om_parent0001");
  expect(out).not.toContain("mentioned:");
});

test("external group without --reply-to or mentions: no false claims either way", async () => {
  const { env } = fakeLark();
  const flags = new Map<string, string | true>([["as-is", true]]);
  const { out } = await capture(() => partyCommand(["send", CHAT, "hello"], { positional: [], flags }, "zh", env, core));
  expect(out).toContain("已经由 lark-cli-ext 发出 7400000000000000001");
  expect(out).not.toContain("没有通知到人");
  expect(out).not.toContain("没挂成");
});

test("--reaction on join is checked before anything runs", async () => {
  const { env, log } = fakeLark();
  const flags = new Map<string, string | true>([["reaction", "THUMBSUP"]]);
  await expect(partyCommand(["join", CHAT], { positional: [], flags }, "en", env, core)).rejects.toThrow(/already means an answer/);
  flags.set("reaction", "get");
  await expect(partyCommand(["join", CHAT], { positional: [], flags }, "en", env, core)).rejects.toThrow(/did you mean Get/);
  expect(() => readFileSync(log, "utf8")).toThrow();
});

test("lark-cli-ext version gate: 0.2.0 and later read <at> tags and --reply-to", () => {
  expect(extSupportsMentions('{"ok":true,"name":"lark-cli-ext","version":"0.2.0"}')).toBe(true);
  expect(extSupportsMentions('{"ok":true,"version":"1.0.0"}')).toBe(true);
  expect(extSupportsMentions('{"ok":true,"version":"0.1.1"}')).toBe(false);
  expect(extSupportsMentions("unknown command")).toBe(false);
  expect(extSupportsMentions("")).toBe(false);
});

const RICH_OK = '{"ok":true,"data":{"message_id":"7400000000000000002"},"mentions":[{"userId":"7001","name":"Luis"}],"reply":{"rootId":"7100","parentId":"7100","thread":false}}';

test("lark-cli-ext 0.2.0: <at> tags and --reply-to go through, the output reports what it confirmed", async () => {
  const { env, extLog } = fakeLark("0.2.0", RICH_OK);
  const flags = new Map<string, string | true>([["reply-to", "om_parent0001"], ["as-is", true]]);
  const { out } = await capture(() => partyCommand(["send", CHAT, "@Luis", "收到"], { positional: [], flags }, "en", env, core));
  const args = readFileSync(extLog, "utf8").split("\n").filter((a) => a !== "");
  expect(args).toEqual(["send-chat", "--chat", CHAT, "--text", '<at user_id="' + KARL + '">Luis</at> 收到', "--reply-to", "om_parent0001", "--as", "user"]);
  expect(out).toContain("sent 7400000000000000002 through lark-cli-ext");
  expect(out).toContain("mentioned: Luis");
  expect(out).not.toContain("plain text");
  expect(out).not.toContain("not threaded");
});

test("lark-cli-ext 0.2.0 that reports no reply target or fewer mentions: say so, never claim them", async () => {
  const { env } = fakeLark("0.2.0", '{"ok":true,"data":{"message_id":"7400000000000000003"}}');
  const flags = new Map<string, string | true>([["reply-to", "om_parent0001"], ["as-is", true]]);
  const { out } = await capture(() => partyCommand(["send", CHAT, "@Luis", "收到"], { positional: [], flags }, "en", env, core));
  expect(out).not.toContain("mentioned:");
  expect(out).toContain("did not confirm the @ of Luis");
  expect(out).toContain("did not confirm it is a reply to om_parent0001");
  expect(out).not.toContain("it is a new message");
});

test("lark-cli-ext refusing the send (unresolved @ or om_): reported as failed, sent once, never retried with other flags", async () => {
  const { env, extLog } = fakeLark("0.2.0", '{"ok":false,"error":"om_ 查不到"}');
  const flags = new Map<string, string | true>([["reply-to", "om_parent0001"], ["as-is", true]]);
  const { err } = await capture(() => partyCommand(["send", CHAT, "@Luis", "收到"], { positional: [], flags }, "en", env, core));
  expect(readFileSync(extLog, "utf8").split("\n").filter((a) => a === "send-chat").length).toBe(1);
  expect(err).toContain("lark-cli-ext could not send to this external chat: om_ 查不到");
  expect(process.exitCode).toBe(1);
  process.exitCode = 0;
});

test("lark-cli-ext dying without an explicit ok:false: outcome unknown (exit 3), budget kept, never resent", async () => {
  const { env, extLog } = fakeLark("0.2.0", "Segmentation fault");
  const flags = new Map<string, string | true>([["as-is", true]]);
  const { err } = await capture(() => partyCommand(["send", CHAT, "hi"], { positional: [], flags }, "en", env, core));
  expect(process.exitCode).toBe(3);
  expect(err).toContain("may have gone out. Do not send it again");
  expect(err).not.toContain("could not send");
  process.exitCode = 0;
  expect(readFileSync(extLog, "utf8").split("\n").filter((a) => a === "send-chat").length).toBe(1);
  expect(party(readState(env)).sends[CHAT]).toBe(1);
});

test("lark-cli-ext 0.2.0 reporting a different person: only names it reports back count", async () => {
  const { env } = fakeLark("0.2.0", '{"ok":true,"data":{"message_id":"7400000000000000004"},"mentions":[{"userId":"7009","name":"Someone"}]}');
  const flags = new Map<string, string | true>([["as-is", true]]);
  const { out } = await capture(() => partyCommand(["send", CHAT, "@Luis", "hi"], { positional: [], flags }, "en", env, core));
  expect(out).not.toContain("mentioned: Luis");
  expect(out).toContain("did not confirm the @ of Luis");
});
