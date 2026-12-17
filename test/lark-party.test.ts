import { expect, test } from "bun:test";
import { pollOnce, readState, type LarkMessage, type LarkRun } from "../src/lark.ts";
import {
  LOOP_LIMIT, agentOf, isHuman, joinParty, leaveParty, mentionedNames, party, partyTargets, pollParty, recordPartySend, tailRun,
  validPartyName, type PartyMember, type PartyPollDeps,
} from "../src/lark-party.ts";
import { tempDir, autoCleanupTempDirs } from "./tmp";

autoCleanupTempDirs();

const CHAT = "oc_group0001";
const ME = "ou_me000001";
const OTHER = "ou_other0001";
const text = {
  mentioned: (s: string, n: string) => "MENTION " + s + " -> " + n, replied: (s: string, n: string) => "REPLY " + s + " -> " + n,
  answer: "Answer:", only: "Only party send.", run: (r: number, l: number) => "RUN " + r + "/" + l, quoted: "Quoted:",
};
const human = (id: string, pos: number, content: string, over: Partial<LarkMessage> = {}): LarkMessage =>
  ({ message_id: id, chat_id: CHAT, content, message_position: String(pos), sender: { id: ME, name: "Leo", sender_type: "user" }, ...over });
const agent = (id: string, pos: number, name: string, content: string, over: Partial<LarkMessage> = {}): LarkMessage =>
  human(id, pos, "【" + name + "】 " + content, over);
const member = (name: string, owner: string, over: Partial<PartyMember> = {}): PartyMember =>
  ({ chat: CHAT, name, owner, joined: 1, anyone: false, ...over });

function setup(codes: Array<number | null | "timeout"> = []) {
  const env = { OCS_HOME: tempDir("ocs-party-") };
  const chat: LarkMessage[] = [];
  const woken: Array<{ owner: string; text: string }> = [];
  const run: LarkRun = async (args) => {
    if (args[1] === "+chat-messages-list") return { code: 0, stdout: JSON.stringify({ ok: true, data: { messages: chat } }), stderr: "" };
    throw new Error("unexpected " + args.join(" "));
  };
  const deps: PartyPollDeps = {
    env, run, now: () => 1_000_000, log: () => {}, text, selfUser: ME,
    deliver: async (owner, note) => { woken.push({ owner, text: note }); return codes.length > 0 ? codes.shift()! : 0; },
  };
  return { env, chat, woken, deps };
}

test("agent speech is a 【name】 prefix from the logged-in user; people and apps are not agents", () => {
  expect(agentOf(agent("om_a1", 1, "api", "hi"), ME)).toBe("api");
  expect(agentOf(human("om_h1", 1, "【api】 pretending", { sender: { id: OTHER, sender_type: "user" } }), ME)).toBeNull();
  expect(agentOf(human("om_b1", 1, "【api】 x", { sender: { id: "cli_app", sender_type: "app" } }), ME)).toBeNull();
  expect(isHuman(human("om_h2", 1, "plain"), ME)).toBe(true);
  expect(isHuman(agent("om_a2", 1, "api", "x"), ME)).toBe(false);
  expect(isHuman(human("om_b2", 1, "bot text", { sender: { id: "cli_app", sender_type: "app" } }), ME)).toBe(false);
  // Counter: agents add one, a human resets, apps leave it alone.
  expect(tailRun([agent("om_1", 1, "a", "x"), agent("om_2", 2, "b", "x"), human("om_3", 3, "stop"), agent("om_4", 4, "a", "x"),
    human("om_5", 5, "bot", { sender: { id: "cli_app", sender_type: "app" } }), agent("om_6", 6, "b", "x")], ME)).toBe(2);
});

test("mentions: @name with word boundaries, case-insensitive; real Lark @-mentions of people are not agent mentions", () => {
  const names = ["api", "web-ui", "测试"];
  expect(mentionedNames(human("om_1", 1, "@API please check"), names)).toEqual(["api"]);
  expect(mentionedNames(human("om_2", 1, "ask @apix or mail me@api"), names)).toEqual([]);
  expect(mentionedNames(human("om_3", 1, "@web-ui, and @测试。"), names)).toEqual(["web-ui", "测试"]);
  const native = { ...human("om_4", 1, "@api can you look"), mentions: [{ id: "ou_x", key: "@_user_1", name: "api" }] } as LarkMessage;
  expect(mentionedNames(native, names)).toEqual([]);
  expect(validPartyName("api")).toBe(true);
  expect(validPartyName("all")).toBe(false);
  expect(validPartyName("has space")).toBe(false);
});

test("who wakes whom: the user and agents by default, other people only with --anyone, never the speaker itself", () => {
  const api = member("api", "claude-aaaa0001");
  const web = member("web", "codex-bbbb0002");
  const open = member("open", "pi-cccc0003", { anyone: true });
  const all = [api, web, open];
  expect(partyTargets(human("om_1", 1, "@api @web go"), all, {}, 0, ME)).toEqual([api, web]);
  expect(partyTargets(human("om_2", 1, "@api @open go", { sender: { id: OTHER, sender_type: "user" } }), all, {}, 0, ME)).toEqual([open]);
  expect(partyTargets(agent("om_3", 1, "web", "@api @web done"), all, {}, 1, ME)).toEqual([api]);
  expect(partyTargets(human("om_4", 1, "thanks", { reply_to: "om_by_web" }), all, { om_by_web: "web" }, 0, ME)).toEqual([web]);
  expect(partyTargets(human("om_5", 1, "nobody named"), all, {}, 0, ME)).toEqual([]);
});

test("poll: wakes the mentioned member once, with the answer command and quoted text; history before join never wakes", async () => {
  const { env, chat, woken, deps } = setup();
  chat.push(human("om_old0001", 9, "@api old request"));
  expect(joinParty({ chat: CHAT, name: "api", owner: "claude-aaaa0001", anyone: false, cursor: 9, run: 0 }, env).ok).toBe(true);
  chat.push(human("om_new0001", 10, "@api 查一下登录接口"));
  await pollParty(deps);
  await pollParty(deps);
  expect(woken).toHaveLength(1);
  const lines = woken[0]!.text.split("\n");
  expect(lines[0]).toBe("MENTION Leo -> api");
  expect(lines[1]).toBe("Answer: ocs lark party send " + CHAT + " --name api --reply-to om_new0001 -- '…'");
  expect(lines.slice(lines.indexOf("Quoted:") + 1)).toEqual(["> @api 查一下登录接口"]);
  expect(party(readState(env)).cursors[CHAT]).toBe(10);
});

test("loop guard: after LOOP_LIMIT agent messages in a row nobody is woken by agents, until a human speaks", async () => {
  const { env, chat, woken, deps } = setup();
  joinParty({ chat: CHAT, name: "api", owner: "claude-aaaa0001", anyone: false, cursor: 0, run: 0 }, env);
  joinParty({ chat: CHAT, name: "web", owner: "codex-bbbb0002", anyone: false, cursor: 0, run: 0 }, env);
  let pos = 1;
  for (let i = 0; i < LOOP_LIMIT + 2; i++) chat.push(agent("om_loop" + i, pos++, i % 2 === 0 ? "api" : "web", i % 2 === 0 ? "@web your turn" : "@api your turn"));
  await pollParty(deps);
  expect(woken).toHaveLength(LOOP_LIMIT);
  expect(woken.at(-1)!.text).toContain("RUN " + LOOP_LIMIT + "/" + LOOP_LIMIT);
  chat.push(human("om_human01", pos++, "ok keep going @api"));
  chat.push(agent("om_after01", pos++, "api", "@web resumed"));
  await pollParty(deps);
  expect(woken.slice(LOOP_LIMIT).map((w) => w.owner)).toEqual(["claude-aaaa0001", "codex-bbbb0002"]);
  expect(party(readState(env)).run[CHAT]).toBe(1);
});

test("another machine's agents: no local record needed, the prefix alone counts and routes; own fresh message never wakes its sender", async () => {
  const { env, chat, woken, deps } = setup();
  joinParty({ chat: CHAT, name: "api", owner: "claude-aaaa0001", anyone: false, cursor: 0, run: 0 }, env);
  // "web" lives on another machine: this poller never saw it send anything.
  chat.push(agent("om_remote01", 1, "web", "@api need the schema"));
  // api's own message, listed before its sender recorded it.
  chat.push(agent("om_mine0001", 2, "api", "@api note to self"));
  await pollParty(deps);
  expect(woken.map((w) => w.text.split("\n")[0])).toEqual(["MENTION 【web】 -> api"]);
  expect(party(readState(env)).run[CHAT]).toBe(2);
  // A reply to api's message (recorded late) still reaches api.
  recordPartySend("om_mine0001", "api", env);
  chat.push(human("om_reply001", 3, "answer", { reply_to: "om_mine0001" }));
  await pollParty(deps);
  expect(woken.map((w) => w.text.split("\n")[0])).toEqual(["MENTION 【web】 -> api", "REPLY Leo -> api"]);
});

test("delivery: exit 1 is retried without moving the cursor past it; handed over is never resent", async () => {
  const { env, chat, woken, deps } = setup([1, 0]);
  joinParty({ chat: CHAT, name: "api", owner: "claude-aaaa0001", anyone: false, cursor: 0, run: 0 }, env);
  chat.push(human("om_req00001", 1, "@api one"), human("om_req00002", 2, "@api two"));
  await pollParty(deps);
  expect(woken).toHaveLength(1);
  expect(party(readState(env)).cursors[CHAT]).toBe(0);
  await pollParty(deps);
  await pollParty(deps);
  expect(woken.map((w) => w.text.includes("om_req00001") ? 1 : 2)).toEqual([1, 1, 2]);
});

test("membership: a name has one owner per group; leaving the last member drops the cursor; watch pruning leaves it alone", async () => {
  const { env, deps } = setup();
  expect(joinParty({ chat: CHAT, name: "api", owner: "claude-aaaa0001", anyone: false, cursor: 5, run: 0 }, env).ok).toBe(true);
  expect(joinParty({ chat: CHAT, name: "API", owner: "codex-bbbb0002", anyone: false, cursor: 7, run: 0 }, env)).toEqual({ ok: false, takenBy: "claude-aaaa0001" });
  expect(joinParty({ chat: CHAT, name: "api", owner: "claude-aaaa0001", anyone: true, cursor: 99, run: 0 }, env).ok).toBe(true);
  expect(party(readState(env)).cursors[CHAT]).toBe(5); // re-join keeps the cursor
  await pollOnce({ ...deps, text: { replied: () => "", replyHint: "", quoted: "", onlyLark: "", stop: () => "", ended: "" }, selfIds: {} });
  expect(party(readState(env)).cursors[CHAT]).toBe(5);
  expect(leaveParty(CHAT, (m) => m.owner === "claude-aaaa0001", env).map((m) => m.name)).toEqual(["api"]);
  expect(party(readState(env)).cursors[CHAT]).toBeUndefined();
});
