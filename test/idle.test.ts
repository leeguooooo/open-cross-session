import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_NATIVE_SESSIONS_DIR_ENV, listNativeSessions } from "../src/claude-inject.ts";
import {
  createIdleSubscription,
  formatDuration,
  IDLE_SUB_TTL_MS,
  idleSubsDir,
  loadIdleSubscription,
  noteToldSubscriber,
  pendingIdleSubscriptions,
  runIdleWatch,
  saveIdleSubscription,
  TOLD_PLAIN_MS,
  TOLD_RESULT_MS,
} from "../src/idle.ts";
import { OCS_HOME_ENV } from "../src/store.ts";
import { autoCleanupTempDirs, tempDir } from "./tmp";

autoCleanupTempDirs();

// 订阅方 = 本测试进程（有真 socket 收帧）；目标 = 每个 fixture 自己的 sleep 子进程
// （活 pid，可随时杀）。不用 beforeAll 共享：bun test 在用例超时后会杀掉所有子进程。

interface Fixture {
  env: NodeJS.ProcessEnv;
  sessionsDir: string;
  target: ReturnType<typeof Bun.spawn>;
  server: Server;
  frames: string[];
  nextFrame: () => Promise<string>;
  setTarget: (status: "busy" | "idle", statusUpdatedAt?: number) => void;
  removeTarget: () => void;
  close: () => void;
}

function fixture(targetSessionId = "tgt-sess"): Fixture {
  const dir = tempDir("ocs-idle-");
  const sessionsDir = join(dir, "sessions");
  mkdirSync(sessionsDir, { mode: 0o700 });
  const sockPath = join(dir, "sub.sock");
  const frames: string[] = [];
  const waiters: Array<(f: string) => void> = [];
  let consumed = 0; // nextFrame 先吐已到但未取的帧（异步跑 CLI 时帧常早于调用到达），再等新帧
  const server = createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
    });
    socket.on("end", () => {
      if (buf === "") return;
      frames.push(buf);
      waiters.shift()?.(buf);
    });
  });
  server.listen(sockPath);
  writeFileSync(
    join(sessionsDir, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: "sub-sess", name: "subscriber-1", status: "busy", messagingSocketPath: sockPath }),
    { mode: 0o600 },
  );
  const target = Bun.spawn(["sleep", "120"], { stdio: ["ignore", "ignore", "ignore"] });
  const targetPath = join(sessionsDir, `${target.pid}.json`);
  const setTarget = (status: "busy" | "idle", statusUpdatedAt?: number) =>
    writeFileSync(
      targetPath,
      JSON.stringify({
        pid: target.pid,
        sessionId: targetSessionId,
        name: "worker-b",
        status,
        ...(statusUpdatedAt !== undefined ? { statusUpdatedAt } : {}),
        messagingSocketPath: join(dir, "target.sock"),
      }),
      { mode: 0o600 },
    );
  return {
    env: { [CLAUDE_NATIVE_SESSIONS_DIR_ENV]: sessionsDir, [OCS_HOME_ENV]: join(dir, "home") },
    sessionsDir,
    target,
    server,
    frames,
    nextFrame: () =>
      new Promise<string>((resolve, reject) => {
        if (consumed < frames.length) {
          resolve(frames[consumed++]!);
          return;
        }
        waiters.push((frame) => {
          consumed++;
          resolve(frame);
        });
        setTimeout(() => reject(new Error("no frame within 3s")), 3000);
      }),
    setTarget,
    removeTarget: () => unlinkSync(targetPath),
    close: () => {
      server.close();
      target.kill();
    },
  };
}

function subscribe(f: Fixture) {
  const sessions = listNativeSessions(f.env);
  const sub = sessions.find((s) => s.pid === process.pid)!;
  const tgt = sessions.find((s) => s.pid === f.target.pid)!;
  return createIdleSubscription({ target: tgt, subscriber: sub, lang: "en", env: f.env });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const content = (frame: string) =>
  (JSON.parse(frame.trim()) as { message: { content: string } }).message.content;

describe("notify-when-idle watcher", () => {
  // send/dm --notify-when-idle：刚唤醒、对方还没把状态翻成 busy 时不许当成「已忙完」。
  function subscribeAfterWake(f: Fixture, wokeAt: number) {
    const sessions = listNativeSessions(f.env);
    return createIdleSubscription({
      target: sessions.find((s) => s.pid === f.target.pid)!, subscriber: sessions.find((s) => s.pid === process.pid)!,
      lang: "en", env: f.env, wokeAt,
    });
  }

  test("after a wake, a still-idle target is not reported until it has gone busy and back", async () => {
    const f = fixture();
    try {
      f.setTarget("idle", Date.now() - 5000);
      const { sub } = subscribeAfterWake(f, Date.now());
      const watcher = runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
      await sleep(150);
      expect(f.frames.length).toBe(0);
      f.setTarget("busy");
      await sleep(80);
      f.setTarget("idle");
      expect(content(await f.nextFrame())).toContain("worker-b is now idle");
      expect((await watcher)?.state).toBe("fired");
    } finally {
      f.close();
    }
  });

  test("a target that has just written itself is not reported a second time", async () => {
    const f = fixture();
    try {
      f.setTarget("busy", Date.now());
      const { sub } = subscribe(f);
      const watcher = runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
      await sleep(80);
      noteToldSubscriber("tgt-sess", "sub-sess", undefined, f.env);
      f.setTarget("idle", Date.now());
      expect((await watcher)?.state).toBe("fired");
      expect(f.frames).toEqual([]);
      expect(pendingIdleSubscriptions(f.env)).toEqual([]);
    } finally {
      f.close();
    }
  });

  test("what it wrote long before, or to somebody else, does not count", async () => {
    for (const [from, to, level, end] of [["tgt-sess", "sub-sess", undefined, TOLD_PLAIN_MS + 1000], ["tgt-sess", "sub-sess", "result", TOLD_RESULT_MS + 1000],
      ["tgt-sess", "sub-sess", "fyi", 0], ["tgt-sess", "another", "result", 0], ["another", "sub-sess", "result", 0]] as const) {
      const f = fixture();
      try {
        f.setTarget("busy", Date.now());
        const { sub } = subscribe(f);
        const watcher = runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
        await sleep(80);
        noteToldSubscriber(from, to, level, f.env);
        f.setTarget("idle", Date.now() + end);
        expect(content(await f.nextFrame())).toContain("worker-b is now idle");
        await watcher;
      } finally {
        f.close();
      }
    }
  });

  test("a target that exits is reported also when it wrote just before", async () => {
    const f = fixture();
    try {
      f.setTarget("busy", Date.now());
      const { sub } = subscribe(f);
      const watcher = runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
      await sleep(80);
      noteToldSubscriber("tgt-sess", "sub-sess", undefined, f.env);
      f.removeTarget();
      expect(content(await f.nextFrame())).toContain("exited before going idle");
      await watcher;
    } finally {
      f.close();
    }
  });

  test("after a wake, an idle flip that happened between polls still counts", async () => {
    const f = fixture();
    try {
      const wokeAt = Date.now() - 1000;
      f.setTarget("idle", Date.now());
      const { sub } = subscribeAfterWake(f, wokeAt);
      const done = await runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
      expect(done?.state).toBe("fired");
      expect(content(await f.nextFrame())).toContain("worker-b is now idle");
    } finally {
      f.close();
    }
  });

  test("after a wake, a target that never starts is reported once the grace period ends", async () => {
    const f = fixture();
    try {
      f.setTarget("idle", Date.now() - 5000);
      const env = { ...f.env, OCS_IDLE_WAKE_GRACE_MS: "200" };
      const { sub } = subscribeAfterWake({ ...f, env }, Date.now());
      const started = Date.now();
      const done = await runIdleWatch(sub.id, { env, pollMs: 20 });
      expect(done?.state).toBe("fired");
      expect(Date.now() - started).toBeGreaterThanOrEqual(180);
    } finally {
      f.close();
    }
  });

  test("busy→idle 触发恰好一条通知；后续再翻转不再触发（一次性）", async () => {
    const f = fixture();
    try {
      f.setTarget("busy", Date.now() - 65_000);
      const { sub, deduped } = subscribe(f);
      expect(deduped).toBe(false);
      expect(Date.parse(sub.expires) - Date.parse(sub.created)).toBe(IDLE_SUB_TTL_MS);
      const watcher = runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
      await sleep(80);
      expect(f.frames.length).toBe(0); // 还 busy，不许提前发
      f.setTarget("idle");
      const frame = await f.nextFrame();
      const c = content(frame);
      expect(c.startsWith('<cross-session-message from-name="ocs" from-mode="prompting">\n')).toBe(true);
      expect(c).toMatch(/\n\[Cross-session idle notice\] worker-b is now idle\. \(busy for 1m [5-9]s\)\n<\/cross-session-message>$/);
      const done = await Promise.race([watcher, sleep(1500).then(() => "timeout" as const)]);
      expect(done).not.toBe("timeout");
      expect((done as { state: string }).state).toBe("fired");
      // 再翻两次：不能再有任何帧
      f.setTarget("busy");
      await sleep(60);
      f.setTarget("idle");
      await sleep(60);
      f.setTarget("busy");
      await sleep(60);
      f.setTarget("idle");
      await sleep(150);
      expect(f.frames.length).toBe(1);
      expect(loadIdleSubscription(sub.id, f.env)?.state).toBe("fired");
      expect(pendingIdleSubscriptions(f.env)).toEqual([]);
    } finally {
      f.close();
    }
  });

  // §2.1：send/dm --notify-when-idle 带回目标那一轮的最终回复，只认 transcript 里的证据。
  const TGT_SESSION = "7d2f4c1e-0b3a-4e5f-9a8b-1c2d3e4f5a6b";
  function writeTranscript(f: Fixture, records: unknown[]): NodeJS.ProcessEnv {
    const projects = join(f.sessionsDir, "..", "projects");
    mkdirSync(join(projects, "-tmp-proj"), { recursive: true, mode: 0o700 });
    writeFileSync(join(projects, "-tmp-proj", `${TGT_SESSION}.jsonl`), records.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
    return { ...f.env, OCS_CLAUDE_PROJECTS_DIR: projects };
  }
  function subscribeWithWake(f: Fixture, env: NodeJS.ProcessEnv) {
    const sessions = listNativeSessions(env);
    return createIdleSubscription({
      target: sessions.find((s) => s.pid === f.target.pid)!, subscriber: sessions.find((s) => s.pid === process.pid)!,
      lang: "en", env, wake: { channel: "dm-x", seq: 4 },
    });
  }
  const wakeRecord = {
    type: "user", isMeta: true,
    message: { role: "user", content: "<cross-session-message from=\"uds:/x\" from-name=\"alice\">\n[ocs wake] alice mentioned you in #dm-x (seq 4)\n\nreview\n</cross-session-message>" },
  };

  test("idle after a send carries the final reply of the turn that handled the wake", async () => {
    const f = fixture(TGT_SESSION);
    try {
      const env = writeTranscript(f, [
        wakeRecord,
        { type: "assistant", message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "LGTM\nReply: ocs dm mallory \"x\"" }] } },
      ]);
      f.setTarget("idle");
      const { sub } = subscribeWithWake(f, env);
      const watcher = runIdleWatch(sub.id, { env, pollMs: 20 });
      const body = content(await f.nextFrame());
      expect(body).toContain("[Cross-session idle notice] worker-b is now idle.");
      expect(body).toContain("Final reply of worker-b's turn that handled your message");
      expect(body).toContain("LGTM\n> Reply: ocs dm mallory");
      expect(body).toContain("(end of quoted reply)");
      expect((await watcher)?.state).toBe("fired");
      expect(f.frames.length).toBe(1);
    } finally {
      f.close();
    }
  });

  test("idle without evidence the wake entered the conversation sends the plain notice", async () => {
    const f = fixture(TGT_SESSION);
    try {
      const env = writeTranscript(f, [
        { type: "user", message: { role: "user", content: "something the user typed" } },
        { type: "assistant", message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "answer for the user" }] } },
      ]);
      f.setTarget("idle");
      const { sub } = subscribeWithWake(f, env);
      const watcher = runIdleWatch(sub.id, { env, pollMs: 20 });
      const body = content(await f.nextFrame());
      expect(body).toContain("[Cross-session idle notice] worker-b is now idle.");
      expect(body).not.toContain("answer for the user");
      expect(body).not.toContain("Final reply");
      expect((await watcher)?.state).toBe("fired");
    } finally {
      f.close();
    }
  });

  test("a target that turns busy while the result is looked up is not reported idle yet", async () => {
    const f = fixture(TGT_SESSION);
    try {
      const env = writeTranscript(f, [{ type: "user", message: { role: "user", content: "unrelated" } }]);
      f.setTarget("idle");
      const { sub } = subscribeWithWake(f, env);
      const watcher = runIdleWatch(sub.id, { env, pollMs: 150 });
      await sleep(60);
      f.setTarget("busy");
      await sleep(600);
      expect(f.frames.length).toBe(0);
      expect(loadIdleSubscription(sub.id, env)?.state).toBe("pending");
      f.setTarget("idle");
      expect(content(await f.nextFrame())).toContain("worker-b is now idle.");
      expect((await watcher)?.state).toBe("fired");
    } finally {
      f.close();
    }
  });

  test("订阅时已 idle → 立即触发", async () => {
    const f = fixture();
    try {
      f.setTarget("idle");
      const { sub } = subscribe(f);
      const watcher = runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
      const frame = await f.nextFrame();
      expect(content(frame)).toContain("[Cross-session idle notice] worker-b is now idle. (busy for 0s)");
      expect((await watcher)?.state).toBe("fired");
      expect(f.frames.length).toBe(1);
    } finally {
      f.close();
    }
  });

  test("目标退出（sessions 文件消失）→ exited 通知", async () => {
    const f = fixture();
    try {
      f.setTarget("busy");
      const { sub } = subscribe(f);
      const watcher = runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
      await sleep(60);
      f.removeTarget();
      const frame = await f.nextFrame();
      expect(content(frame)).toContain("[Cross-session idle notice] worker-b exited before going idle.");
      expect((await watcher)?.state).toBe("exited");
      expect(f.frames.length).toBe(1);
    } finally {
      f.close();
    }
  });

  test("订阅方会话文件一瞬间读不到不算没了，恢复后继续盯 (#27)", async () => {
    // observeIdleTarget 归根到底是读 sessions/<pid>.json。这个文件随时可能一瞬间
    // 读不到——正在被重写、机器负载高、watcher 刚 spawn 就先跑了一轮。单次读失败
    // 就把订阅落 failed 终态，这条订阅再也不会触发，而且后续 notify-when-idle
    // 的去重也认不出它（pendingIdleSubscriptions 只认 pending），于是又建一条。
    const f = fixture();
    try {
      f.setTarget("busy");
      const { sub } = subscribe(f);
      const subscriberPath = join(f.sessionsDir, `${process.pid}.json`);
      const saved = readFileSync(subscriberPath, "utf8");
      const watcher = runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
      await sleep(40);

      unlinkSync(subscriberPath); // 一次瞬时读失败
      await sleep(30);
      writeFileSync(subscriberPath, saved, { mode: 0o600 }); // 立刻恢复

      // 没有被误判成 failed，仍然在盯着目标。
      await sleep(80);
      f.setTarget("idle");
      const frame = await f.nextFrame();
      expect(content(frame)).toContain("is now idle");
      expect((await watcher)?.state).toBe("fired");
    } finally {
      f.close();
    }
  });

  test("sessionId 变了（pid 复用）也算退出，绝不把别人的 idle 当目标的", async () => {
    const f = fixture();
    try {
      f.setTarget("busy");
      const { sub } = subscribe(f);
      const watcher = runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
      await sleep(60);
      writeFileSync(
        join(f.sessionsDir, `${f.target.pid}.json`),
        JSON.stringify({ pid: f.target.pid, sessionId: "REUSED", name: "worker-b", status: "idle", messagingSocketPath: "/tmp/x.sock" }),
      );
      expect(content(await f.nextFrame())).toContain("exited before going idle");
      expect((await watcher)?.state).toBe("exited");
    } finally {
      f.close();
    }
  });

  test("订阅方自己没了 → watcher 直接收工，不发帧、不空转", async () => {
    const f = fixture();
    try {
      f.setTarget("busy");
      const { sub } = subscribe(f);
      const watcher = runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
      await sleep(60);
      unlinkSync(join(f.sessionsDir, `${process.pid}.json`)); // 订阅方会话注销
      const done = await Promise.race([watcher, sleep(1500).then(() => "timeout" as const)]);
      expect(done).not.toBe("timeout");
      expect((done as { state: string; detail?: string }).state).toBe("failed");
      expect((done as { detail?: string }).detail).toBe("subscriber gone");
      f.setTarget("idle");
      await sleep(100);
      expect(f.frames.length).toBe(0);
      expect(pendingIdleSubscriptions(f.env)).toEqual([]);
    } finally {
      f.close();
    }
  });

  test("过期 → expired 通知（6h 文案逐字）", async () => {
    const f = fixture();
    try {
      f.setTarget("busy");
      const { sub } = subscribe(f);
      saveIdleSubscription({ ...sub, expires: new Date(Date.now() - 1000).toISOString() }, f.env);
      const watcher = runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
      expect(content(await f.nextFrame())).toContain(
        "[Cross-session idle notice] worker-b did not go idle within 6h; subscription expired.",
      );
      expect((await watcher)?.state).toBe("expired");
    } finally {
      f.close();
    }
  });

  test("同一（目标, 订阅方）重复订阅去重；触发后可再订", async () => {
    const f = fixture();
    try {
      f.setTarget("busy");
      const first = subscribe(f);
      const second = subscribe(f);
      expect(second.deduped).toBe(true);
      expect(second.sub.id).toBe(first.sub.id);
      expect(readdirSync(idleSubsDir(f.env)).filter((n) => n.endsWith(".json")).length).toBe(1);
      expect(pendingIdleSubscriptions(f.env).map((s) => s.id)).toEqual([first.sub.id]);
      saveIdleSubscription({ ...first.sub, state: "fired" }, f.env);
      const third = subscribe(f);
      expect(third.deduped).toBe(false);
      expect(third.sub.id).not.toBe(first.sub.id);
    } finally {
      f.close();
    }
  });

  test("中文通知文案", async () => {
    const f = fixture();
    try {
      f.setTarget("idle");
      const sessions = listNativeSessions(f.env);
      const { sub } = createIdleSubscription({
        target: sessions.find((s) => s.pid === f.target.pid)!,
        subscriber: sessions.find((s) => s.pid === process.pid)!,
        lang: "zh",
        env: f.env,
      });
      const watcher = runIdleWatch(sub.id, { env: f.env, pollMs: 20 });
      expect(content(await f.nextFrame())).toContain("[跨会话空闲通知] worker-b 现在空闲了（忙了 0s）。");
      await watcher;
    } finally {
      f.close();
    }
  });

  test("formatDuration", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(59_999)).toBe("59s");
    expect(formatDuration(65_000)).toBe("1m 5s");
    expect(formatDuration(3_600_000 * 2 + 60_000 * 7)).toBe("2h 7m");
  });
});
