import { describe, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import {
  inboxCursorState,
  listInboxThreads,
  listInboxThreadsFor,
  saveInboxCursor,
  unreadInChannel,
  type InboxIdentityContext,
} from "../src/inbox.ts";
import { seenKey } from "../src/seen-wakes.ts";
import { appendMessage, channelLogPath, listChannels, readRoutedMessages, saveCursor } from "../src/store.ts";
import { autoCleanupTempDirs, tempDir } from "./tmp";

autoCleanupTempDirs();

const ALICE = `workspace:${"a".repeat(64)}`;
const BOB = `workspace:${"b".repeat(64)}`;
const MALLORY = `workspace:${"c".repeat(64)}`;

function fixture(): { env: NodeJS.ProcessEnv; bob: InboxIdentityContext } {
  const home = tempDir("ocs-inbox-");
  return {
    env: { OCS_HOME: home },
    bob: {
      primaryName: "bob-new",
      identities: ["name:bob-new", BOB],
      mentionNames: ["bob-new", "bob-workspace"],
    },
  };
}

describe("lightweight inbox", () => {
  test("只列显式投给当前稳定身份的 DM，不猜测或泄露别人的私信", () => {
    const { env, bob } = fixture();
    appendMessage({
      channel: "dm-alice-bob",
      from: "alice-old",
      from_identity: ALICE,
      to_identity: BOB,
      body: "for bob",
      env,
    });
    appendMessage({
      channel: "dm-alice-mallory",
      from: "alice-old",
      from_identity: ALICE,
      to_identity: MALLORY,
      body: "private for mallory",
      env,
    });
    appendMessage({
      channel: "dm-legacy-unknown",
      from: "someone",
      body: "old DM with no ownership evidence",
      env,
    });

    expect(listInboxThreads(bob, env)).toEqual([expect.objectContaining({
      channel: "dm-alice-bob",
      unread: 1,
      lastFrom: "alice-old",
    })]);
  });

  test("稳定身份 cursor 跨会话改名续用，且自己的消息不算未读", () => {
    const { env, bob } = fixture();
    appendMessage({
      channel: "dm-thread",
      from: "alice-old",
      from_identity: ALICE,
      to_identity: BOB,
      body: "first",
      env,
    });
    appendMessage({
      channel: "dm-thread",
      from: "bob-old",
      from_identity: BOB,
      to_identity: ALICE,
      body: "my reply before restart",
      env,
    });
    const messages = readRoutedMessages("dm-thread", { env });
    const firstState = inboxCursorState("dm-thread", messages, bob, env);
    saveInboxCursor("dm-thread", firstState.consumers, 2, env);

    appendMessage({
      channel: "dm-thread",
      from: "alice-new",
      from_identity: ALICE,
      to_identity: BOB,
      body: "after restart",
      env,
    });
    const restarted = { ...bob, primaryName: "bob-newer", mentionNames: ["bob-newer"] };
    expect(listInboxThreads(restarted, env)).toEqual([expect.objectContaining({
      channel: "dm-thread",
      unread: 1,
      lastSeq: 3,
    })]);
  });

  test("普通频道只在已有 cursor 或被明确提及时进入 inbox", () => {
    const { env, bob } = fixture();
    appendMessage({ channel: "dev", from: "alice", body: "hello @bob-workspace", env });
    appendMessage({ channel: "random", from: "alice", body: "not for bob", env });
    appendMessage({ channel: "joined", from: "alice", body: "old", env });
    saveCursor("joined", bob.primaryName, 1, env);
    appendMessage({ channel: "joined", from: "alice", body: "new update", env });

    expect(listInboxThreads(bob, env).map((thread) => [thread.channel, thread.unread]).sort())
      .toEqual([["dev", 1], ["joined", 1]]);
  });
});

describe("skipping channels of other sessions", () => {
  const carol: InboxIdentityContext = {
    primaryName: "carol",
    identities: ["name:carol", "claude:11111111-2222-4333-8444-555555555555"],
    mentionNames: ["carol", "carol-project"],
  };

  /** Every kind of channel the attribution rules tell apart. */
  function populate(env: NodeJS.ProcessEnv): void {
    const dm = (channel: string, to: string, body = "x") =>
      appendMessage({ channel, from: "alice", from_identity: ALICE, to_identity: to, body, env });
    dm("dm-to-bob", BOB);
    dm("dm-to-mallory", MALLORY, "bob-new and name:carol only appear in the text");
    dm("dm-to-carol", carol.identities[1]!);
    dm("lan-to-bob", "name:bob-new");
    appendMessage({ channel: "dm-legacy", from: "alice", body: "no identities, bob has a cursor", env });
    appendMessage({ channel: "dm-legacy", from: "alice", body: "second", env });
    saveCursor("dm-legacy", "bob-new", 1, env);
    appendMessage({ channel: "dm-legacy-unknown", from: "alice", body: "hello @bob-new", env });
    appendMessage({ channel: "mentioned", from: "alice", body: "look @bob-workspace @carol", env });
    appendMessage({ channel: "routed", from: "alice", from_identity: ALICE, to_identity: BOB, body: "plain channel, routed", env });
    appendMessage({ channel: "joined", from: "alice", body: "nobody named", env });
    appendMessage({ channel: "joined", from: "alice", body: "nobody named again", env });
    saveCursor("joined", "carol", 1, env);
    appendMessage({ channel: "strangers", from: "alice", body: "nobody named", env });
  }

  /** The attribution rules applied to every channel, without any shortcut. */
  function everyChannel(context: InboxIdentityContext, env: NodeJS.ProcessEnv): Array<[string, number]> {
    return listChannels(env).flatMap((channel): Array<[string, number]> => {
      const unread = unreadInChannel(channel, readRoutedMessages(channel, { env }), context, env).length;
      return unread === 0 ? [] : [[channel, unread]];
    });
  }
  const counts = (threads: ReturnType<typeof listInboxThreads>) =>
    threads.map((thread): [string, number] => [thread.channel, thread.unread]).sort();

  test("one identity and several at once list the same as looking at every channel", () => {
    const { env, bob } = fixture();
    populate(env);
    const expected = [bob, carol].map((context) => everyChannel(context, env));
    expect(expected[0]!.map(([channel]) => channel)).toEqual(["dm-legacy", "dm-to-bob", "lan-to-bob", "mentioned", "routed"]);
    expect(expected[1]!.map(([channel]) => channel)).toEqual(["dm-to-carol", "joined", "mentioned"]);
    expect([bob, carol].map((context) => counts(listInboxThreads(context, env)))).toEqual(expected);
    expect(listInboxThreadsFor([bob, carol], env).map(counts)).toEqual(expected);
  });

  test("unrelated channels are not parsed, and several identities share one parse", () => {
    const { env, bob } = fixture();
    populate(env);
    const parse = JSON.parse;
    const parsed: string[] = [];
    JSON.parse = ((text: string, ...rest: []) => {
      parsed.push(text);
      return parse(text, ...rest);
    }) as typeof JSON.parse;
    try {
      listInboxThreads(bob, env);
      expect(parsed.filter((line) => line.includes("only appear in the text"))).toEqual([]);
      expect(parsed.filter((line) => line.includes("plain channel, routed"))).toHaveLength(1);
      parsed.length = 0;
      listInboxThreadsFor([bob, carol], env);
      expect(parsed.filter((line) => line.includes("look @bob-workspace"))).toHaveLength(1);
    } finally {
      JSON.parse = parse;
    }
  });

  test("what one session has seen neither clears nor moves the cursor of another", () => {
    const { env, bob } = fixture();
    appendMessage({ channel: "dev", from: "alice", body: "both have read this", env });
    appendMessage({ channel: "dev", from: "alice", body: "@bob-new @carol look", env });
    saveCursor("dev", "bob-new", 1, env);
    saveCursor("dev", "carol", 1, env);
    const seen = new Set([seenKey("dev", 2)]);
    const [forBob, forCarol] = listInboxThreadsFor([{ ...bob, seen }, { ...carol, seen: new Set<string>() }], env);
    expect(forBob).toEqual([]);
    expect(counts(forCarol!)).toEqual([["dev", 1]]);
    const cursor = (context: InboxIdentityContext) =>
      inboxCursorState("dev", readRoutedMessages("dev", { env }), context, env).cursor;
    expect([cursor(bob), cursor(carol)]).toEqual([2, 1]);
  });

  test("a seen message in an old DM without identities still joins it", () => {
    const { env, bob } = fixture();
    appendMessage({ channel: "dm-old", from: "alice", body: "seen in the conversation", env });
    expect(listInboxThreads({ ...bob, seen: new Set([seenKey("dm-old", 1)]) }, env)).toEqual([]);
    appendMessage({ channel: "dm-old", from: "alice", body: "later", env });
    expect(counts(listInboxThreads(bob, env))).toEqual([["dm-old", 1]]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable channel costs only itself when a handler is given", () => {
    const { env, bob } = fixture();
    populate(env);
    chmodSync(channelLogPath("mentioned", env), 0);
    const failed: string[] = [];
    const [forBob, forCarol] = listInboxThreadsFor([bob, carol], env, (channel) => failed.push(channel));
    expect(failed).toEqual(["mentioned"]);
    expect(counts(forBob!).map(([channel]) => channel)).toEqual(["dm-legacy", "dm-to-bob", "lan-to-bob", "routed"]);
    expect(counts(forCarol!).map(([channel]) => channel)).toEqual(["dm-to-carol", "joined"]);
    expect(() => listInboxThreads(bob, env)).toThrow();
  });
});
