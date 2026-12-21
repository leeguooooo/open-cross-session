import { expect, test } from "bun:test";
import { dmWake, larkChildEnv, noteWake, pollOnce, readState, updateState, type LarkMessage, type LarkRun } from "../../src/lark.ts";
import {
  verdict, partyBatchNote, commitmentHits, selfNameHits, ASK_PENDING, partyNote, ALL_WINDOW_MS, ASK_TTL_MS, sendCount, PARTY_MARK, partyGroupName, partyTitle, LOOP_LIMIT, PARTY_IDLE_MS, beginSend, endSend, joinParty, leaveParty, party, pollParty, resumeParty, wakesUs, withMentions,
  type PartyMember, type PartyPollDeps,
} from "../../src/party/party.ts";
import { chmodSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tempDir, autoCleanupTempDirs } from "../tmp";

autoCleanupTempDirs();

const CHAT = "oc_group0001";
const LEO = "ou_leo000001";
const KARL = "ou_karl00001";
const T1 = "tenant_a";
const text = {
  mentioned: (s: string) => "MENTION " + s, replied: (s: string) => "REPLY " + s, readFirst: "Read:", answer: "Answer:",
  silent: "Silent.", only: "Only.", quoted: "Quoted:",
};
const say = (id: string, pos: number, from: string, content: string, over: Partial<LarkMessage> & { mentions?: unknown } = {}): LarkMessage =>
  ({ message_id: id, chat_id: CHAT, content, message_position: String(pos),
    sender: { id: from, name: from === LEO ? "leo" : "karl", sender_type: "user", tenant_key: T1 } as LarkMessage["sender"], ...over } as LarkMessage);
const at = (...ids: string[]) => ({ mentions: ids.map((id, i) => ({ id, key: "@_user_" + (i + 1), name: id === LEO ? "leo" : "karl" })) });
const member = (over: Partial<PartyMember> = {}): PartyMember => ({ chat: CHAT, owner: "claude-aaaa0001", joined: 1, active: 1, tenant: T1, ...over });

function machine(self: string, chat: LarkMessage[], codes: Array<number | null | "timeout"> = []) {
  const env = { OCS_HOME: tempDir("ocs-party-") };
  const woken: Array<{ owner: string; text: string }> = [];
  const reacted: string[] = [];
  let clock = 1_000_000;
  const run: LarkRun = async (args) => {
    if (args[1] === "+chat-messages-list") return { code: 0, stdout: JSON.stringify({ ok: true, data: { messages: chat } }), stderr: "" };
    throw new Error("unexpected " + args.join(" "));
  };
  const deps: PartyPollDeps = {
    env, run, now: () => clock, log: () => {}, text, selfUser: self,
    deliver: async (owner, note) => { woken.push({ owner, text: note }); return codes.length > 0 ? codes.shift()! : 0; },
    react: async (id) => { reacted.push(id); },
  };
  return { env, woken, reacted, deps, tick: (ms: number) => { clock += ms; } };
}

test("who wakes us: someone else's @-mention of us or reply to us; never our own messages, apps or other tenants", () => {
  const m = member();
  const mine = new Set(["om_mine0001"]);
  expect(wakesUs(say("om_1", 1, KARL, "@leo look", at(LEO)), m, LEO, mine)).toBe("mention");
  expect(wakesUs(say("om_2", 1, KARL, "ok", { reply_to: "om_mine0001" }), m, LEO, mine)).toBe("reply");
  expect(wakesUs(say("om_3", 1, KARL, "@karl", at(KARL)), m, LEO, mine)).toBeNull();
  expect(wakesUs(say("om_4", 1, LEO, "@leo note to self", at(LEO)), m, LEO, mine)).toBeNull();
  expect(wakesUs(say("om_5", 1, KARL, "@leo", { ...at(LEO), sender: { id: "cli_bot", sender_type: "app" } }), m, LEO, mine)).toBeNull();
  expect(wakesUs(say("om_6", 1, KARL, "@leo", { ...at(LEO), sender: { id: KARL, sender_type: "user", tenant_key: "other" } as LarkMessage["sender"] }), m, LEO, mine)).toBeNull();
  expect(wakesUs(say("om_7", 1, KARL, "leo in plain text"), m, LEO, mine)).toBeNull();
  expect(wakesUs(say("om_8", 1, KARL, "@所有人", { mentions: [{ id: "all", name: "所有人" }] }), m, LEO, mine)).toBeNull();
});

test("@name becomes a real mention; exact names only, ambiguous refuses, agent-written <at> tags are inert", () => {
  const users = [{ id: KARL, name: "karl" }, { id: "ou_kw0000001", name: "Karl Wang" }, { id: "ou_amy000001", name: "amy" }, { id: "ou_amy000002", name: "Amy" }];
  const a = withMentions("@karl 看下 @Karl Wang 的改动，mail me@karl.dev", users);
  expect(a).toEqual({ ok: true, mentioned: [{ id: KARL, name: "karl" }, { id: "ou_kw0000001", name: "Karl Wang" }], unknown: [],
    plain: "@karl 看下 @Karl Wang 的改动，mail me@karl.dev",
    text: '<at user_id="' + KARL + '">karl</at> 看下 <at user_id="ou_kw0000001">Karl Wang</at> 的改动，mail me@karl.dev' });
  expect(withMentions("@amy ping", users)).toMatchObject({ ok: false, candidates: [{ id: "ou_amy000001" }, { id: "ou_amy000002" }] });
  expect(withMentions("@ou_amy000002 ping", users)).toMatchObject({ ok: true, text: '<at user_id="ou_amy000002">Amy</at> ping' });
  expect(withMentions('<at user_id="all">x</at> and @Override', users)).toMatchObject({ ok: true, unknown: ["Override"] });
  expect((withMentions('<at user_id="all">x</at>', users) as { text: string }).text).not.toContain("<at user_id");
});

test("a colleague's @-mention wakes this machine's session once, with read and answer commands and the text quoted", async () => {
  const chat: LarkMessage[] = [say("om_old0001", 9, KARL, "@leo old", at(LEO))];
  const { env, woken, deps } = machine(LEO, chat);
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 9, tenant: T1, title: "login bug" }, env);
  chat.push(say("om_ask00001", 10, KARL, "@leo 登录接口返回 500，你那边看下", at(LEO)), say("om_self0001", 11, LEO, "@karl 我看看", at(KARL)));
  await pollParty(deps);
  await pollParty(deps);
  expect(woken).toHaveLength(1);
  const lines = woken[0]!.text.split("\n");
  expect(lines[0]).toBe("MENTION karl");
  expect(lines[1]).toBe("Read: ocs lark party read " + CHAT);
  expect(lines[2]).toBe("Answer: ocs lark party send " + CHAT + " --reply-to om_ask00001 -- '…'");
  expect(lines.slice(lines.indexOf("Quoted:") + 1)).toEqual(["> @leo 登录接口返回 500，你那边看下"]);
  expect(party(readState(env)).mine).toContain("om_self0001");
});

test("two people, two machines: leo's agent @karl wakes karl's session, karl's reply wakes leo's; nobody is woken by themselves", async () => {
  const chat: LarkMessage[] = [];
  const leo = machine(LEO, chat);
  const karl = machine(KARL, chat);
  joinParty({ chat: CHAT, owner: "claude-leo00001", cursor: 0, tenant: T1 }, leo.env);
  joinParty({ chat: CHAT, owner: "codex-karl0001", cursor: 0, tenant: T1 }, karl.env);
  chat.push(say("om_leo00001", 1, LEO, "@karl 前端传的 token 格式对吗", at(KARL)));
  await pollParty(leo.deps);
  await pollParty(karl.deps);
  chat.push(say("om_karl0001", 2, KARL, "对的，见 auth.ts", { reply_to: "om_leo00001" }));
  await pollParty(leo.deps);
  await pollParty(karl.deps);
  expect(leo.woken.map((w) => w.owner + " " + w.text.split("\n")[0])).toEqual(["claude-leo00001 REPLY karl"]);
  expect(karl.woken.map((w) => w.owner + " " + w.text.split("\n")[0])).toEqual(["codex-karl0001 MENTION leo"]);
});

test("loop guard: LOOP_LIMIT agent sends in a row, then refused; failed sends give the budget back; resume resets", () => {
  const { env } = machine(LEO, []);
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: T1 }, env);
  for (let i = 0; i < LOOP_LIMIT; i++) {
    expect(beginSend(CHAT, env).ok).toBe(true);
    endSend(CHAT, i === 0 ? "failed" : { id: "om_sent" + String(i).padStart(4, "0") }, env);
  }
  expect(beginSend(CHAT, env)).toEqual({ ok: true }); // the failed one came back
  endSend(CHAT, "unknown", env); // may have gone out: stays spent
  expect(beginSend(CHAT, env)).toEqual({ ok: false, count: LOOP_LIMIT });
  resumeParty(CHAT, env);
  expect(beginSend(CHAT, env).ok).toBe(true);
});

test("loop guard resets when the person types in Lark, not on the agent's own messages, not on a send still in flight", async () => {
  const chat: LarkMessage[] = [];
  const { env, deps, tick } = machine(LEO, chat);
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: T1 }, env);
  const sends = () => party(readState(env)).sends[CHAT];
  beginSend(CHAT, env); endSend(CHAT, { id: "om_agent001" }, env);
  beginSend(CHAT, env); // in flight: listed before its id is recorded
  chat.push(say("om_agent001", 1, LEO, "agent said"), say("om_agent002", 2, LEO, "agent again"), say("om_other01", 3, KARL, "karl talks"));
  await pollParty(deps);
  expect(sends()).toBe(2);
  endSend(CHAT, { id: "om_agent002" }, env);
  tick(60_000);
  beginSend(CHAT, env); endSend(CHAT, { id: "om_agent003" }, env); // nothing in flight now
  chat.push(say("om_agent003", 4, LEO, "agent, recorded"));
  await pollParty(deps);
  expect(sends()).toBe(3);
  chat.push(say("om_typed001", 5, LEO, "我自己说一句"));
  await pollParty(deps);
  expect(sends()).toBe(0);
});

test("delivery: one wake per round per group; exit 1 is retried and the cursor waits; handed over is never resent", async () => {
  const chat: LarkMessage[] = [];
  const { env, woken, reacted, deps } = machine(LEO, chat, [1, 0]);
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: T1 }, env);
  chat.push(say("om_req00001", 1, KARL, "@leo one", at(LEO)), say("om_chat0001", 2, KARL, "chatter"), say("om_req00002", 3, KARL, "@leo two", at(LEO)));
  await pollParty(deps); // exit 1
  expect(party(readState(env)).cursors[CHAT]).toBe(0);
  expect(reacted).toEqual([]);
  await pollParty(deps); // handed over
  await pollParty(deps);
  expect(woken).toHaveLength(2);
  for (const w of woken) { expect(w.text).toContain("om_req00001"); expect(w.text).toContain("om_req00002"); expect(w.text).not.toContain("om_chat0001"); }
  expect(party(readState(env)).cursors[CHAT]).toBe(3);
  expect(reacted).toEqual(["om_req00001", "om_req00002"]); // once each, only after it was handed over
  // A message arriving later is a new wake of its own; the handed-over ones are not repeated.
  chat.push(say("om_req00003", 4, KARL, "@leo three", at(LEO)));
  await pollParty(deps);
  expect(woken).toHaveLength(3);
  expect(woken[2]!.text).toContain("om_req00003");
  expect(woken[2]!.text).not.toContain("om_req00001");
});

test("delivery: a message already handed over (or left in flight by a crashed poller) is left out of the batch", async () => {
  const chat: LarkMessage[] = [];
  const { env, woken, deps } = machine(LEO, chat);
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: T1 }, env);
  updateState(env, (s) => { s.handled.push("p:om_req00001@" + CHAT); s.inflight.push("p:om_req00002@" + CHAT); });
  chat.push(say("om_req00001", 1, KARL, "@leo one", at(LEO)), say("om_req00002", 2, KARL, "@leo two", at(LEO)), say("om_req00003", 3, KARL, "@leo three", at(LEO)));
  await pollParty(deps);
  expect(woken).toHaveLength(1);
  expect(woken[0]!.text).toContain("om_req00003");
  expect(woken[0]!.text).not.toContain("om_req00001");
  expect(woken[0]!.text).not.toContain("om_req00002");
});

test("batched note: newest quoted whole first, older ones beyond the budget counted with how to read them, under 4 KiB", () => {
  const member = { chat: CHAT, owner: "claude-aaaa0001", joined: 0, active: 0, tenant: T1, all: true };
  const items = Array.from({ length: 8 }, (_, i) => ({ message: say("om_big0000" + i, i + 1, KARL, String(i) + "x".repeat(900)), kind: "message" as const }));
  const note = partyBatchNote(items, member, { ...text, more: (n: number) => "MORE " + n });
  expect(Buffer.byteLength(note)).toBeLessThan(4096);
  expect(note).toContain("om_big00007");
  expect(note).not.toContain("om_big00000");
  const shown = items.filter((x) => note.includes(String(x.message.message_id))).length;
  expect(note).toContain("MORE " + (8 - shown));
  expect(note).toContain("ocs lark party read " + CHAT);
  expect(note).toContain("--reply-to om_big00007");
  // One message: the single-message note, unchanged.
  expect(partyBatchNote(items.slice(0, 1), member, text)).toBe(partyNote(items[0]!.message, member, "message", text));
});

test("membership: one session per group (a later join takes over), ends after 7 idle days, survives watch pruning", async () => {
  const { env, deps, tick } = machine(LEO, []);
  expect(joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 5, tenant: T1 }, env).previous).toBeNull();
  expect(joinParty({ chat: CHAT, owner: "codex-bbbb0002", cursor: 99, tenant: T1 }, env, 1_000_000).previous).toBe("claude-aaaa0001");
  expect(party(readState(env)).cursors[CHAT]).toBe(5);
  await pollOnce({ ...deps, text: { replied: () => "", replyHint: "", quoted: "", onlyLark: "", stop: () => "", ended: "" }, selfIds: {} });
  expect(party(readState(env)).members.map((m) => m.owner)).toEqual(["codex-bbbb0002"]);
  tick(PARTY_IDLE_MS + 1);
  expect((await pollParty(deps)).members).toBe(0);
  expect(party(readState(env)).cursors[CHAT]).toBeUndefined();
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 7, tenant: T1 }, env);
  expect(leaveParty(CHAT, env)?.owner).toBe("claude-aaaa0001");
  expect(leaveParty(CHAT, env)).toBeNull();
});

test("several groups on one machine stay apart: own session, cursor, loop guard and failures per group", async () => {
  const A = "oc_groupA001", B = "oc_groupB001";
  const chats: Record<string, LarkMessage[]> = { [A]: [], [B]: [] };
  const down = new Set<string>();
  const { env, woken, deps } = machine(LEO, [], [0, 1, 0, 0]);
  deps.run = async (args) => {
    const chat = args[args.indexOf("--chat-id") + 1]!;
    if (down.has(chat)) return { code: 1, stdout: "", stderr: "network down" };
    return { code: 0, stdout: JSON.stringify({ ok: true, data: { messages: chats[chat] } }), stderr: "" };
  };
  joinParty({ chat: A, owner: "claude-aaaa0001", cursor: 0, tenant: T1, title: "login bug" }, env);
  joinParty({ chat: B, owner: "codex-bbbb0002", cursor: 0, tenant: T1, title: "pay bug" }, env);
  const inA = (id: string, pos: number) => ({ ...say(id, pos, KARL, "@leo A", at(LEO)), chat_id: A });
  const inB = (id: string, pos: number) => ({ ...say(id, pos, KARL, "@leo B", at(LEO)), chat_id: B });

  // A cannot be read this round; B is woken anyway.
  down.add(A);
  chats[A]!.push(inA("om_a0000001", 1));
  chats[B]!.push(inB("om_b0000001", 1));
  const r1 = await pollParty(deps);
  expect(r1.errors).toHaveLength(1);
  expect(woken.map((w) => w.owner)).toEqual(["codex-bbbb0002"]);
  expect(party(readState(env)).cursors).toEqual({ [A]: 0, [B]: 1 });

  // A is back; its delivery fails once (exit 1) and waits, B goes on.
  down.delete(A);
  chats[B]!.push(inB("om_b0000002", 2));
  await pollParty(deps);
  await pollParty(deps);
  expect(woken.map((w) => w.owner + " " + w.text.split("\n")[1])).toEqual([
    "codex-bbbb0002 Read: ocs lark party read " + B,
    "claude-aaaa0001 Read: ocs lark party read " + A, // exit 1, retried
    "codex-bbbb0002 Read: ocs lark party read " + B,
    "claude-aaaa0001 Read: ocs lark party read " + A,
  ]);
  expect(party(readState(env)).cursors).toEqual({ [A]: 1, [B]: 2 });

  // A's loop guard is spent; B can still send.
  for (let i = 0; i < LOOP_LIMIT; i++) { beginSend(A, env); endSend(A, { id: "om_as" + String(i).padStart(6, "0") }, env); }
  expect(beginSend(A, env).ok).toBe(false);
  expect(beginSend(B, env).ok).toBe(true);
  endSend(B, { id: "om_bs000001" }, env);

  // Leaving A keeps B as it was.
  leaveParty(A, env);
  const p = party(readState(env));
  expect(p.members.map((m) => m.chat)).toEqual([B]);
  expect(p.cursors).toEqual({ [B]: 2 });
  expect(p.sends).toEqual({ [B]: 1 });
});

test("someone else's big group: --mention-only ignores replies, --keep stays past 7 idle days; a later join sets both anew", async () => {
  const chat: LarkMessage[] = [];
  const { env, woken, deps, tick } = machine(LEO, chat);
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: T1, keep: true, mentionOnly: true }, env);
  chat.push(say("om_mine0001", 1, LEO, "我看了，是缓存的问题"), say("om_reply001", 2, KARL, "收到", { reply_to: "om_mine0001" }),
    say("om_at000001", 3, KARL, "@leo 那个缓存多久过期", at(LEO)));
  await pollParty(deps);
  expect(woken.map((w) => w.text.split("\n")[0])).toEqual(["MENTION karl"]);
  tick(PARTY_IDLE_MS + 1);
  expect((await pollParty(deps)).members).toBe(1);
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 99, tenant: T1 }, env, 2_000_000_000);
  const m = party(readState(env)).members[0]!;
  expect([m.keep, m.mentionOnly, party(readState(env)).cursors[CHAT]]).toEqual([undefined, undefined, 3]);
  tick(PARTY_IDLE_MS * 400);
  expect((await pollParty(deps)).members).toBe(0);
});

test("group names carry the Agent Party mark once; titles drop it", () => {
  expect(partyGroupName("实物活动联调")).toBe(PARTY_MARK + "实物活动联调");
  expect(partyGroupName(PARTY_MARK + "实物活动联调")).toBe(PARTY_MARK + "实物活动联调");
  expect(partyTitle(PARTY_MARK + "实物活动联调")).toBe("实物活动联调");
  expect(partyGroupName(partyTitle("实物活动联调" + PARTY_MARK))).toBe(PARTY_MARK + "实物活动联调");
  expect(partyGroupName("x".repeat(80)).length).toBe(60);
});

test("stop-slop flags AI wording in Chinese party messages; absent checker or English text passes", async () => {
  const { slopHits } = await import("../../src/party/cli.ts");
  const dir = tempDir("ocs-slop-");
  const bin = dir + "/stop-slop";
  writeFileSync(bin, "#!/bin/sh\ngrep -q 非常 \"$2\" && echo '{\"items\":[{\"level\":\"A\",\"name\":\"程度副词\",\"hits\":[{\"excerpt\":\"【非常】重要\"}]},{\"level\":\"C\",\"name\":\"句长\",\"hits\":[{\"excerpt\":\"x\"}]}]}' || echo '{\"items\":[]}'\n");
  chmodSync(bin, 0o755);
  const env = { ...process.env, OCS_HOME: dir, OCS_STOP_SLOP: bin };
  expect(await slopHits("这个非常重要", env)).toEqual(["· 程度副词：【非常】重要"]);
  expect(await slopHits("看了日志，是 token 过期", env)).toEqual([]);
  expect(await slopHits("this is very important", env)).toBeNull();
  expect(await slopHits("这个非常重要", { ...env, OCS_STOP_SLOP: dir + "/missing" })).toBeNull();
});

test("asks: only the user's own 👍 / 👎 decides; a decision wakes the asker once and the ask is gone", async () => {
  expect(verdict([{ emoji: "THUMBSUP", by: KARL }], LEO)).toBeNull();
  expect(verdict([{ emoji: "Typing", by: LEO }], LEO)).toBeNull();
  expect(verdict([{ emoji: "THUMBSUP", by: LEO }, { emoji: "ThumbsDown", by: LEO }], LEO)).toBeNull();
  expect(verdict([{ emoji: "OK", by: LEO }, { emoji: "ThumbsDown", by: KARL }], LEO)).toBe("yes");
  expect(verdict([{ emoji: "ThumbsDown", by: LEO }], LEO)).toBe("no");

  const env = { OCS_HOME: tempDir("ocs-ask-") };
  let reactions: Array<{ reaction_type: { emoji_type: string }; operator: { operator_id: string } }> = [];
  const run: LarkRun = async (args) => {
    const out = args[1] === "reactions" ? { ok: true, data: { items: reactions } } : { ok: true, data: { messages: [] } };
    return { code: 0, stdout: JSON.stringify(out), stderr: "" };
  };
  const woken: Array<{ owner: string; text: string }> = [];
  let clock = 1_000_000;
  const deps: PartyPollDeps = {
    env, run, now: () => clock, log: () => {}, selfUser: LEO,
    text: { ...text, decided: (yes, chat, id) => (yes ? "YES " : "NO ") + chat + " " + id },
    deliver: async (owner, note) => { woken.push({ owner, text: note }); return 0; },
  };
  updateStateForTest(env, [{ chat: CHAT, id: "om_ask000001", owner: "claude-a", at: clock, text: "要不要改 X？" }, { chat: CHAT, id: "om_ask000002", owner: "claude-a", at: clock, text: "old" }]);
  reactions = [{ reaction_type: { emoji_type: "THUMBSUP" }, operator: { operator_id: KARL } }];
  await pollParty(deps);
  expect(woken).toEqual([]);
  reactions = [{ reaction_type: { emoji_type: "THUMBSUP" }, operator: { operator_id: LEO } }];
  await pollParty(deps);
  await pollParty(deps);
  expect(woken.map((w) => w.text.split("\n")[0])).toEqual(["YES " + CHAT + " om_ask000001", "YES " + CHAT + " om_ask000002"]);
  expect(woken[0]!.text).toContain("> 要不要改 X？");
  expect(party(readState(env)).asks).toEqual([]);
  updateStateForTest(env, [{ chat: CHAT, id: "om_ask000003", owner: "claude-a", at: clock, text: "q" }]);
  clock += ASK_TTL_MS + 1;
  await pollParty(deps);
  expect(party(readState(env)).asks).toEqual([]);
  expect(woken.length).toBe(2);
});

function updateStateForTest(env: NodeJS.ProcessEnv, asks: Array<{ chat: string; id: string; owner: string; at: number; text: string }>) {
  updateState(env, (s) => { party(s).asks = asks; });
}

test("--all: any message from a person of our tenant wakes; still never our own, apps, other tenants, system or sender-less messages", () => {
  const m = member({ all: true });
  const mine = new Set<string>();
  expect(wakesUs(say("om_a1", 1, KARL, "接口 500 了"), m, LEO, mine)).toBe("message");
  expect(wakesUs(say("om_a2", 1, KARL, "@leo", at(LEO)), m, LEO, mine)).toBe("mention");
  expect(wakesUs(say("om_a3", 1, LEO, "我自己说"), m, LEO, mine)).toBeNull();
  expect(wakesUs(say("om_a4", 1, KARL, "bot", { sender: { id: "cli_bot", sender_type: "app" } }), m, LEO, mine)).toBeNull();
  expect(wakesUs(say("om_a5", 1, KARL, "x", { sender: { id: KARL, sender_type: "user", tenant_key: "other" } as LarkMessage["sender"] }), m, LEO, mine)).toBeNull();
  expect(wakesUs(say("om_a6", 1, KARL, "karl joined", { msg_type: "system" }), m, LEO, mine)).toBeNull();
  expect(wakesUs(say("om_a7", 1, KARL, "x", { sender: undefined }), m, LEO, mine)).toBeNull();
  expect(wakesUs(say("om_a8", 1, KARL, "接口 500 了"), member(), LEO, mine)).toBeNull();
});

test("--all group: every message wakes once with the group-message header; system messages do not", async () => {
  const chat: LarkMessage[] = [];
  const { env, woken, deps } = machine(LEO, chat);
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: T1, all: true }, env);
  chat.push(say("om_q0000001", 1, KARL, "支付回调没到"), say("om_sys00001", 2, KARL, "karl 修改了群名", { msg_type: "system" }), say("om_q0000002", 3, KARL, "订单号 123"));
  await pollParty({ ...deps, text: { ...text, wrote: (s: string) => "WROTE " + s } });
  await pollParty({ ...deps, text: { ...text, wrote: (s: string) => "WROTE " + s } });
  // Both in one wake (same round), the system message in neither.
  expect(woken).toHaveLength(1);
  expect(woken[0]!.text).toContain("om_q0000001");
  expect(woken[0]!.text).toContain("--reply-to om_q0000002");
  expect(woken[0]!.text).not.toContain("om_sys00001");
  chat.push(say("om_q0000003", 4, KARL, "还在吗"));
  await pollParty({ ...deps, text: { ...text, wrote: (s: string) => "WROTE " + s } });
  expect(woken[1]!.text.split("\n")[0]).toBe("WROTE karl");
});

test("--keep --all membership never expires; a join sets --all exactly as given", async () => {
  const { env, deps, tick } = machine(LEO, []);
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: T1, all: true, keep: true }, env, 1_000_000);
  tick(PARTY_IDLE_MS * 10);
  expect((await pollParty(deps)).members).toBe(1);
  expect(party(readState(env)).members[0]).toMatchObject({ all: true, keep: true });
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: T1 }, env, 1_000_000 + PARTY_IDLE_MS * 10);
  const plain = party(readState(env)).members[0]!;
  expect(plain.all).toBeUndefined();
  expect(plain.keep).toBeUndefined();
  tick(PARTY_IDLE_MS + 1);
  expect((await pollParty(deps)).members).toBe(0);
});

test("loop guard in an --all group: at most LOOP_LIMIT agent sends per rolling hour; without --all the old rule stays", () => {
  const env = { OCS_HOME: tempDir("ocs-party-") };
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: T1, all: true, keep: true }, env);
  const t0 = 5_000_000;
  // Steady answers every 10 minutes never pause: only the last hour counts.
  for (let i = 0; i < 3 * LOOP_LIMIT; i++) { expect(beginSend(CHAT, env, t0 + i * 600_000).ok).toBe(true); endSend(CHAT, { id: "om_s" + String(i).padStart(6, "0") }, env, t0 + i * 600_000); }
  // A burst stops at LOOP_LIMIT and opens again as the hour rolls on.
  const t1 = t0 + 100 * ALL_WINDOW_MS;
  for (let i = 0; i < LOOP_LIMIT; i++) expect(beginSend(CHAT, env, t1 + i).ok).toBe(true);
  expect(beginSend(CHAT, env, t1 + LOOP_LIMIT)).toEqual({ ok: false, count: LOOP_LIMIT });
  expect(sendCount(party(readState(env)), party(readState(env)).members[0]!, t1 + LOOP_LIMIT)).toBe(LOOP_LIMIT);
  expect(beginSend(CHAT, env, t1 + ALL_WINDOW_MS).ok).toBe(true);
  // A failed send gives its slot back; resume clears the window.
  endSend(CHAT, "failed", env);
  resumeParty(CHAT, env);
  expect(party(readState(env)).times[CHAT]).toBeUndefined();
  // Without --all the hour changes nothing.
  const plain = { OCS_HOME: tempDir("ocs-party-") };
  joinParty({ chat: CHAT, owner: "claude-aaaa0001", cursor: 0, tenant: T1 }, plain);
  for (let i = 0; i < LOOP_LIMIT; i++) beginSend(CHAT, plain, t0 + i * 600_000);
  expect(beginSend(CHAT, plain, t0 + 10 * ALL_WINDOW_MS)).toEqual({ ok: false, count: LOOP_LIMIT });
});

test("a wake parked for lack of a live session is recorded for status; a real wake clears it", () => {
  const env = { OCS_HOME: tempDir("ocs-park-") };
  const parked = '{"v":1,"command":"dm","stored":true,"wake":"parked","exit":0,"lines":[]}';
  expect(dmWake("noise\n" + parked + "\n")).toBe("parked");
  expect(dmWake("not json")).toBeNull();
  noteWake(env, "claude-gone0001", dmWake(parked), 100);
  noteWake(env, "claude-gone0001", "parked", 200);
  noteWake(env, "claude-gone0001", "failed", 300);
  expect(readState(env).parked).toEqual({ "claude-gone0001": { since: 100, last: 200, count: 2 } });
  noteWake(env, "claude-gone0001", null, 400);
  expect(readState(env).parked["claude-gone0001"]?.count).toBe(2);
  noteWake(env, "claude-gone0001", "accepted", 500);
  expect(readState(env).parked).toEqual({});
});

test("lark poller login item: its own label and unit running `ocs lark serve`; none on Windows; the LAN one is unchanged", async () => {
  const { larkAutostartPlan } = await import("../../src/lark-cli.ts");
  const { autostartPlan } = await import("../../src/lan-autostart.ts");
  const mac = larkAutostartPlan({ OCS_HOME: "/tmp/h" }, "darwin", "/Users/x")!;
  expect(mac).toMatchObject({ kind: "file", path: join("/Users/x", "Library", "LaunchAgents", "com.leeguooooo.ocs.lark.plist") });
  const content = (mac as { content: string }).content;
  expect(content).toContain("<string>com.leeguooooo.ocs.lark</string>");
  expect(content).toContain("<string>lark</string>\n    <string>serve</string>");
  expect(content).toContain("<key>OCS_HOME</key>");
  expect(content).toContain("<key>StandardOutPath</key>\n  <string>" + join("/tmp/h", "lark", "poller.log") + "</string>");
  expect(content).toContain("<false/>"); // no KeepAlive: `ocs lark stop` stops it, a busy lock does not respawn-loop
  const linux = larkAutostartPlan({}, "linux", "/home/x")!;
  expect(linux).toMatchObject({ path: join("/home/x", ".config", "systemd", "user", "ocs-lark.service"), activate: ["systemctl", "--user", "enable", "ocs-lark.service"] });
  expect((linux as { content: string }).content).toMatch(/ExecStart=.* lark serve\n/);
  expect(larkAutostartPlan({}, "win32", "C:\\Users\\x")).toBeNull();
  expect(autostartPlan("linux", ["/o"], {}, "/home/x")).toMatchObject({ path: join("/home/x", ".config", "systemd", "user", "ocs-lan.service") });
  expect(autostartPlan("win32", ["C:\\o.exe"], {}, "C:\\x")).toMatchObject({ kind: "registry", value: "ocs-lan" });
});

test("lark-cli runs with its own directory on PATH (launchd gives a bare PATH and lark-cli is an env-node script)", () => {
  const bin = join("/Users/x", ".nvm", "bin", "lark-cli");
  const path = larkChildEnv(bin, { PATH: ["/usr/bin", "/bin"].join(delimiter), OCS_HOME: "/h" }).PATH!.split(delimiter);
  expect(path.slice(0, 3)).toEqual(["/usr/bin", "/bin", join("/Users/x", ".nvm", "bin")]);
  expect(path).toContain("/opt/homebrew/bin");
  expect(new Set(path).size).toBe(path.length);
});


test("party send: wording that commits the user is caught, facts pass (#129)", () => {
  for (const s of ["行 服务端来改，今天给你时间", "我来改", "可以，做", "今天合进 test，最快明天上正式服", "没问题，安排上", "就按你说的来", "I'll fix it by tomorrow"]) {
    expect(commitmentHits(s).length).toBeGreaterThan(0);
  }
  for (const s of ["可以，做法是先查日志", "看了日志，是 token 过期", "今天上午看了日志，报错在 auth 模块", "后端会处理空值", "这个接口之前改过", "I'll check the log first", "今天上线的版本有这个问题", "这周发版的包里没有", "我就做了个测试"]) {
    expect(commitmentHits(s)).toEqual([]);
  }
});

test("party send: the user's own name outside an @-mention is caught (#130)", () => {
  expect(selfNameHits("今天合进 test，最快明天上正式服，leo 确认后开工", ["leo"])).toEqual(["leo"]);
  expect(selfNameHits("Leo said so", ["leo"])).toEqual(["leo"]);
  expect(selfNameHits("等郭立确认", ["郭立"])).toEqual(["郭立"]);
  expect(selfNameHits("@leo 看下", ["leo"])).toEqual([]);
  expect(selfNameHits("leopard 和 cleo", ["leo"])).toEqual([]);
  expect(selfNameHits("用户反馈登录失败", ["leo", "用户"].slice(0, 1))).toEqual([]);
  expect(selfNameHits("我来看", ["我"])).toEqual([]);
  expect(selfNameHits("分支 fix/leo-zt8874-mail-balances 合进 test 了，路径 /Users/leo/x，邮件 leo@corp.com，站点 leo.dev", ["leo"])).toEqual([]);
  expect(selfNameHits("这个要问 leo.", ["leo"])).toEqual(["leo"]);
  expect(selfNameHits("leo-zt 分支", ["leo"])).toEqual([]);
  expect(selfNameHits("目录 ~/work/leo 下，分支 zt8874-leo 也有", ["leo"])).toEqual([]);
  expect(selfNameHits("分支 fix/task-郭立，站点 郭立.dev，邮件 郭立@corp.com，@郭立 看下", ["郭立"])).toEqual([]);
});

test("party ask: the waiting marker alone is no answer", () => {
  expect(verdict([{ emoji: ASK_PENDING, by: LEO }], LEO)).toBeNull();
  expect(verdict([{ emoji: ASK_PENDING, by: LEO }, { emoji: "THUMBSUP", by: LEO }], LEO)).toBe("yes");
});

test("party wake notes tell the agent to speak as the user and to --ask, and stay under 4096 bytes", async () => {
  const { partyNoteText } = await import("../../src/party/cli.ts");
  const big = (n: number) => "测".repeat(n);
  for (const lang of ["zh", "en"] as const) {
    const T = partyNoteText(lang);
    const m = member({ title: big(60), chat: "oc_" + "y".repeat(32) });
    const msg = (i: number) => say("om_" + "x".repeat(30) + String(i).padStart(2, "0"), i, KARL, big(5000), at(LEO));
    const single = partyNote(msg(1), m, "mention", T);
    const batch = partyBatchNote([1, 2, 3, 4, 5].map((i) => ({ message: msg(i), kind: "mention" as const })), m, T);
    const small = partyBatchNote([1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ message: say("om_" + "z".repeat(30) + String(i).padStart(2, "0"), i, KARL, big(300), at(LEO)), kind: "mention" as const })), m, T);
    for (const note of [single, batch, small]) {
      expect(Buffer.byteLength(note)).toBeLessThan(4096);
      expect(note).toContain("--ask");
    }
  }
});

test("party ask: a decision takes the waiting marker off", async () => {
  const env = { OCS_HOME: tempDir("ocs-party-") };
  const calls: string[][] = [];
  const run: LarkRun = async (args) => {
    calls.push([...args]);
    const out = args[1] === "reactions" && args[2] === "list"
      ? { ok: true, data: { items: [
        { reaction_id: "r_wait", reaction_type: { emoji_type: ASK_PENDING }, operator: { operator_id: LEO } },
        { reaction_id: "r_karl", reaction_type: { emoji_type: ASK_PENDING }, operator: { operator_id: KARL } },
        { reaction_id: "r_yes", reaction_type: { emoji_type: "THUMBSUP" }, operator: { operator_id: LEO } },
      ] } }
      : { ok: true, data: { messages: [] } };
    return { code: 0, stdout: JSON.stringify(out), stderr: "" };
  };
  const deps: PartyPollDeps = {
    env, run, now: () => 1_000_000, log: () => {}, selfUser: LEO,
    text: { ...text, decided: (yes, chat, id) => (yes ? "YES " : "NO ") + chat + " " + id },
    deliver: async () => { approvedAtWake = party(readState(env)).approved; return 0; },
  };
  let approvedAtWake: string[] = [];
  updateStateForTest(env, [{ chat: CHAT, id: "om_ask000001", owner: "claude-a", at: 1_000_000, text: "q" }]);
  await pollParty(deps);
  expect(approvedAtWake).toEqual(["om_ask000001"]);
  const deletes = calls.filter((a) => a[1] === "reactions" && a[2] === "delete").map((a) => JSON.parse(a[a.indexOf("--params") + 1]!));
  expect(deletes).toEqual([{ message_id: "om_ask000001", reaction_id: "r_wait" }]);
  expect(party(readState(env)).approved).toEqual(["om_ask000001"]);
});

test("party ask: an ask dropped after 3 days loses its marker too", async () => {
  const env = { OCS_HOME: tempDir("ocs-party-") };
  const calls: string[][] = [];
  const run: LarkRun = async (args) => {
    calls.push([...args]);
    const out = args[1] === "reactions" && args[2] === "list"
      ? { ok: true, data: { items: [{ reaction_id: "r_wait", reaction_type: { emoji_type: ASK_PENDING }, operator: { operator_id: LEO } }] } }
      : { ok: true, data: { messages: [] } };
    return { code: 0, stdout: JSON.stringify(out), stderr: "" };
  };
  const deps: PartyPollDeps = { env, run, now: () => 1_000_000 + ASK_TTL_MS + 1, log: () => {}, selfUser: LEO, text, deliver: async () => 0 };
  updateStateForTest(env, [{ chat: CHAT, id: "om_ask000009", owner: "claude-a", at: 1_000_000, text: "q" }]);
  await pollParty(deps);
  expect(calls.filter((a) => a[1] === "reactions" && a[2] === "delete").length).toBe(1);
  expect(party(readState(env)).asks).toEqual([]);
  expect(party(readState(env)).approved).toEqual([]);
});

test("party send refusals: every reason at once; --ask and an approved reply may commit, never name the user", async () => {
  const { sendRefusals } = await import("../../src/party/cli.ts");
  const { partyMessages } = await import("../../src/party/i18n.ts");
  const L = partyMessages("en");
  const body = "行 服务端来改，今天给你，leo 确认后开工";
  const plain = sendRefusals(body, { ask: false, approved: false, slop: ["· x"], names: ["leo"] }, L);
  expect(plain.length).toBe(3);
  expect(plain.join("\n")).toContain("--ask");
  const asked = sendRefusals(body, { ask: true, approved: false, slop: null, names: ["leo"] }, L);
  expect(asked.length).toBe(1);
  expect(asked[0]).toContain("leo");
  expect(sendRefusals("好，我来改，今天给你", { ask: false, approved: true, slop: null, names: ["leo"] }, L)).toEqual([]);
  expect(sendRefusals("好，我来改，今天给你", { ask: false, approved: false, slop: null, names: ["leo"] }, L).length).toBe(1);
  expect(sendRefusals("看了日志，是 token 过期", { ask: false, approved: false, slop: [], names: ["leo"] }, L)).toEqual([]);
});
