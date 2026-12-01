import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { closeSync, mkdirSync, openSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyQueueOutcome,
  codexFallbackDirs,
  codexHosts,
  codexQueueAvailable,
  codexQueueSupported,
  codexRolloutPath,
  codexRolloutHolderPids,
  isCodexRolloutHolder,
  codexThreadLivePid,
  codexThreadLivePids,
  diagnoseCodexLiveness,
  queueCodexThread,
  resetCodexCliProbeCache,
  resolveCodexBinary,
} from "../src/codex-queue.ts";
import { autoCleanupTempDirs, tempDir } from "./tmp";

autoCleanupTempDirs();

const THREAD_LIVE = "11111111-1111-2222-3333-444444444444";
const THREAD_DEAD = "22222222-1111-2222-3333-444444444444";
const UNKNOWN = "33333333-1111-2222-3333-444444444444";

/** 两个 rollout：调用方自己决定给哪个开 fd（开着的那个就是「活会话」）。 */
function rolloutFixture(): { env: NodeJS.ProcessEnv; live: string; dead: string } {
  const codexHome = tempDir("ocs-codexq-");
  const day = join(codexHome, "sessions", "2026", "09", "07");
  mkdirSync(day, { recursive: true });
  const live = join(day, `rollout-2026-09-07T10-00-00-${THREAD_LIVE}.jsonl`);
  const dead = join(day, `rollout-2026-09-07T09-00-00-${THREAD_DEAD}.jsonl`);
  writeFileSync(live, "");
  writeFileSync(dead, "");
  return { env: { CODEX_HOME: codexHome }, live, dead };
}

/** 假的 `codex`：记录收到的参数，永远成功。 */
function fakeCodexBin(options: { queueSupported?: boolean } = {}): {
  env: NodeJS.ProcessEnv;
  argsLog: string;
} {
  const bin = tempDir("ocs-codexbin-");
  const argsLog = join(bin, "args.log");
  const help = options.queueSupported === false
    ? "Usage: codex queue"
    : "Usage: codex queue [OPTIONS] --thread <THREAD> --message <TEXT>";
  writeFileSync(
    join(bin, "codex"),
    `#!/bin/sh
if [ "$1" = "queue" ] && [ "$2" = "--help" ]; then printf '%s\\n' ${JSON.stringify(help)}; exit 0; fi
printf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}
echo "Queued message 01a079c9-7318-7192-ae2c-8078515ad91a for thread $3."
`,
    { mode: 0o755 },
  );
  resetCodexCliProbeCache();
  return { env: { PATH: `${bin}:/usr/bin:/bin` }, argsLog };
}

describe("codex-queue：thread → rollout 路径", () => {
  test("按 thread id 找到 rollout；未知 thread 与非法 id 都是 null", () => {
    const { env, live } = rolloutFixture();
    expect(codexRolloutPath(THREAD_LIVE, env)).toBe(live);
    expect(codexRolloutPath(UNKNOWN, env)).toBeNull();
    expect(codexRolloutPath("not-a-uuid", env)).toBeNull();
  });
});

describe("codex-queue：活性判定（rollout fd 持有者）", () => {
  test("原始持有者探测：有人持有 rollout fd 即命中；无人持有为空", () => {
    const { env, live } = rolloutFixture();
    const fd = openSync(live, "r");
    try {
      // 本测试进程自己持有 fd，所以 lsof 报出来的就是我们自己的 pid。
      expect(codexRolloutHolderPids([THREAD_LIVE], env).get(THREAD_LIVE)).toBe(process.pid);
      expect(codexRolloutHolderPids([THREAD_DEAD], env).size).toBe(0);
    } finally {
      closeSync(fd);
    }
    expect(codexRolloutHolderPids([THREAD_LIVE], env).size).toBe(0);
  });

  test("批量探测只认真正被持有的那个（部分未命中时 lsof 退 1，不算失败）", () => {
    const { env, live } = rolloutFixture();
    const fd = openSync(live, "r");
    try {
      const holders = codexRolloutHolderPids([THREAD_LIVE, THREAD_DEAD, UNKNOWN], env);
      expect(holders.get(THREAD_LIVE)).toBe(process.pid);
      expect(holders.has(THREAD_DEAD)).toBe(false);
      expect(holders.has(UNKNOWN)).toBe(false);
    } finally {
      closeSync(fd);
    }
  });

  test("持有 rollout 的非 codex 进程不算活会话（issue #35）", () => {
    const { env, live } = rolloutFixture();
    const fd = openSync(live, "r");
    try {
      // 真 lsof 查本进程的 fd；身份 fixture 明确是无 Codex/Desktop 祖先的索引器。
      // 测试本身可能由 ChatGPT.app/Codex 启动，不能把真实宿主祖先误当成第三方。
      const indexer = new Map([[process.pid, { ppid: 0, tty: "??", comm: "/fixture/indexer" }]]);
      expect(codexThreadLivePid(THREAD_LIVE, env, indexer)).toBeNull();
      expect(codexThreadLivePids([THREAD_LIVE], env, indexer).size).toBe(0);
    } finally {
      closeSync(fd);
    }
  });
});

describe("codex-queue：持有者身份校验", () => {
  const table = new Map([
    // 索引类第三方进程：名字里带 codex，但 basename 不是 codex。
    [755, { ppid: 1, tty: "??", comm: "/opt/tools/codex-issue-runner" }],
    // 终端里裸跑的 codex TUI。
    [65_597, { ppid: 4200, tty: "ttys002", comm: "/opt/homebrew/bin/codex" }],
    [4200, { ppid: 1, tty: "ttys002", comm: "/bin/zsh" }],
    // Desktop 托管：持有者挂在 ChatGPT.app 进程树下。
    [900, { ppid: 800, tty: "??", comm: "/usr/bin/some-helper" }],
    [800, { ppid: 1, tty: "??", comm: "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT" }],
  ]);

  test("codex 二进制本身算，ChatGPT.app 后代算，其它持有者一律不算", () => {
    expect(isCodexRolloutHolder(65_597, table)).toBe(true);
    expect(isCodexRolloutHolder(900, table)).toBe(true);
    expect(isCodexRolloutHolder(755, table)).toBe(false);
    expect(isCodexRolloutHolder(999_999, table)).toBe(false);
  });

  test("codex-cxs TUI and its children are live; similarly named monitors are not", () => {
    const cxs = new Map([
      [100, { ppid: 1, tty: "ttys019", comm: "/Users/leo/.local/bin/codex-cxs" }],
      [101, { ppid: 100, tty: "ttys019", comm: "/usr/bin/helper" }],
      [102, { ppid: 1, tty: "??", comm: "/opt/tools/codex-cxs-monitor" }],
      [103, { ppid: 1, tty: "??", comm: "/opt/tools/not-codex-cxs" }],
    ]);
    expect(isCodexRolloutHolder(100, cxs)).toBe(true);
    expect(isCodexRolloutHolder(101, cxs)).toBe(true);
    expect(isCodexRolloutHolder(102, cxs)).toBe(false);
    expect(isCodexRolloutHolder(103, cxs)).toBe(false);
  });

  test("a codex-cxs rollout holder is found without accepting an unrelated open rollout", () => {
    const { env, live, dead } = rolloutFixture();
    const liveFd = openSync(live, "r");
    const deadFd = openSync(dead, "r");
    const table = new Map([[process.pid, { ppid: 1, tty: "ttys019", comm: "/fixture/codex-cxs" }]]);
    try {
      // Only requested threads are eligible, even when the same transport holds other files.
      const found = codexThreadLivePids([THREAD_LIVE], env, table);
      expect(found.get(THREAD_LIVE)).toBe(process.pid);
      expect(found.has(THREAD_DEAD)).toBe(false);
    } finally {
      closeSync(liveFd);
      closeSync(deadFd);
    }
  });
});

describe("codex-queue：列不出时说清原因", () => {
  const NOW = Date.now();
  const codexSelf = () => new Map([[process.pid, { ppid: 1, tty: "ttys001", comm: "/fixture/codex" }]]);

  /** 临时把 lsof 换成假的：探测固定用进程自己的 PATH，不看调用方 env。 */
  function withFakeLsof<T>(script: string | null, run: (argsLog: string) => T): T {
    const bin = tempDir("ocs-lsofbin-");
    const argsLog = join(bin, "args.log");
    if (script !== null) writeFileSync(join(bin, "lsof"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}\n${script}\n`, { mode: 0o755 });
    const saved = process.env.PATH;
    process.env.PATH = bin; // 没写假 lsof 时 PATH 里就没有 lsof
    try {
      return run(argsLog);
    } finally {
      process.env.PATH = saved;
    }
  }

  test("没有 rollout 文件 → no-rollouts（提示 CODEX_HOME）", () => {
    const env = { CODEX_HOME: tempDir("ocs-codexempty-") };
    expect(diagnoseCodexLiveness(env, { now: NOW, table: codexSelf() }).kind).toBe("no-rollouts");
  });

  test("lsof 跑不起来 → probe-failed，不能报成没人持有", () => {
    const { env } = rolloutFixture();
    const why = withFakeLsof(null, () => diagnoseCodexLiveness(env, { now: NOW, table: codexSelf() }));
    expect(why.kind).toBe("probe-failed");
  });

  test("lsof 带 -n -P（不做反向 DNS，慢网络下不拖过超时）", () => {
    const { env } = rolloutFixture();
    withFakeLsof("exit 1", (argsLog) => {
      codexRolloutHolderPids([THREAD_LIVE], env);
      diagnoseCodexLiveness(env, { now: NOW, table: codexSelf() });
      const lines = readFileSync(argsLog, "utf8").trim().split("\n");
      expect(lines.length).toBe(2);
      for (const line of lines) expect(line.startsWith("-n -P ")).toBe(true);
    });
  });

  test("近期 rollout 无人持有 → no-holder；持有者是 codex → live", () => {
    const { env, live } = rolloutFixture();
    expect(diagnoseCodexLiveness(env, { now: NOW, table: codexSelf() })).toEqual({
      kind: "no-holder",
      recent: 2,
      root: join(env.CODEX_HOME!, "sessions"),
    });
    const fd = openSync(live, "r");
    try {
      expect(diagnoseCodexLiveness(env, { now: NOW, table: codexSelf() })).toEqual({ kind: "live", pids: [process.pid] });
    } finally {
      closeSync(fd);
    }
  });

  test("持有者没过身份校验 → holder-rejected，并报出进程名", () => {
    const { env, live } = rolloutFixture();
    const indexer = new Map([[process.pid, { ppid: 0, tty: "??", comm: "/fixture/node" }]]);
    const fd = openSync(live, "r");
    try {
      expect(diagnoseCodexLiveness(env, { now: NOW, table: indexer })).toEqual({
        kind: "holder-rejected",
        holders: [{ pid: process.pid, comm: "/fixture/node" }],
      });
    } finally {
      closeSync(fd);
    }
  });

  test("24 小时内没写过的 rollout 不算近期", () => {
    const { env } = rolloutFixture();
    const why = diagnoseCodexLiveness(env, { now: NOW + 2 * 24 * 60 * 60 * 1000, table: codexSelf() });
    expect(why).toEqual({ kind: "no-holder", recent: 0, root: join(env.CODEX_HOME!, "sessions") });
  });
});

describe("codex-queue：投递", () => {
  // These fixtures cover hosts both with and without a CLI. Keep the two
  // machine-wide fallback locations from picking up the developer's real CLI.
  const access = fs.accessSync;
  function isolateSystemCodex() {
    return spyOn(fs, "accessSync").mockImplementation((path, mode) => {
      if (path === "/opt/homebrew/bin/codex" || path === "/usr/local/bin/codex") {
        throw new Error("codex is absent from the fixture's system directories");
      }
      return access(path, mode);
    });
  }
  let systemAccess: ReturnType<typeof isolateSystemCodex>;
  beforeEach(() => { systemAccess = isolateSystemCodex(); });
  afterEach(() => { systemAccess.mockRestore(); });

  test("目标活着时才真的 queue，参数按 --thread/--message 传", () => {
    const rollout = rolloutFixture();
    const bin = fakeCodexBin();
    const env = { ...rollout.env, ...bin.env };
    const fd = openSync(rollout.live, "r");
    try {
      // livePid 由调用方传入（复用 who/dm 已经做过的、校验过身份的探测）；测试进程
      // 自己不是 codex，现场探测会（正确地）判死。
      const result = queueCodexThread({
        threadId: THREAD_LIVE,
        prompt: "hello",
        env,
        livePid: process.pid,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("unreachable");
      expect(result.threadId).toBe(THREAD_LIVE);
      expect(result.pid).toBe(process.pid);
      expect(result.messageId).toBe("01a079c9-7318-7192-ae2c-8078515ad91a");
    } finally {
      closeSync(fd);
    }
    expect(Bun.file(bin.argsLog).text()).resolves.toContain(
      `queue --thread ${THREAD_LIVE} --message hello`,
    );
  });

  test("目标不在跑就绝不 queue：queue 是写 thread store，对死会话照样成功", async () => {
    const rollout = rolloutFixture();
    const bin = fakeCodexBin();
    const result = queueCodexThread({
      threadId: THREAD_DEAD,
      prompt: "hello",
      env: { ...rollout.env, ...bin.env },
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("not-live");
    // 关键：一个字都没发出去，欠账留给 inbox。
    expect(await Bun.file(bin.argsLog).exists()).toBe(false);
  });

  test("非法 thread id 直接拒绝，不 spawn", async () => {
    const bin = fakeCodexBin();
    const result = queueCodexThread({ threadId: "nope", prompt: "x", env: bin.env });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("bad-thread-id");
    expect(await Bun.file(bin.argsLog).exists()).toBe(false);
  });

  test("PATH 上没有 codex 时报 unavailable，不静默当成功", () => {
    resetCodexCliProbeCache();
    const rollout = rolloutFixture();
    const empty = tempDir("ocs-nobin-");
    const result = queueCodexThread({
      threadId: THREAD_LIVE,
      prompt: "x",
      env: { ...rollout.env, PATH: empty },
      livePid: process.pid,
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("unavailable");
    resetCodexCliProbeCache();
  });

  // launchd / systemd --user 拉起的局域网守护进程 PATH 只有系统目录，
  // 官方安装脚本放在 ~/.local/bin 的 codex 不在里面（真实复现：PATH=/usr/bin:/bin:/usr/sbin:/sbin）。
  test("精简 PATH 下也能用 ~/.local/bin 里的 codex，并用绝对路径 spawn", async () => {
    resetCodexCliProbeCache();
    const rollout = rolloutFixture();
    const bin = fakeCodexBin();
    const home = tempDir("ocs-home-");
    mkdirSync(join(home, ".local"), { recursive: true });
    const dir = (bin.env.PATH ?? "").split(":")[0]!;
    symlinkSync(dir, join(home, ".local", "bin"));
    const env = { ...rollout.env, HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
    resetCodexCliProbeCache();
    expect(resolveCodexBinary(env)).toBe(join(home, ".local", "bin", "codex"));
    expect(codexQueueAvailable(env)).toBe(true);
    const result = queueCodexThread({ threadId: THREAD_LIVE, prompt: "hello", env, livePid: process.pid });
    expect(result.ok).toBe(true);
    expect(await Bun.file(bin.argsLog).text()).toContain(`queue --thread ${THREAD_LIVE} --message hello`);
    resetCodexCliProbeCache();
  });

  test("PATH 优先于兜底目录；兜底目录只认可执行的普通文件", () => {
    const onPath = fakeCodexBin();
    const home = tempDir("ocs-home-");
    mkdirSync(join(home, ".local", "bin", "codex"), { recursive: true }); // 目录不是可执行文件
    expect(resolveCodexBinary({ HOME: home, PATH: "/nonexistent" })).toBeNull();
    expect(resolveCodexBinary({ ...onPath.env, HOME: home })).toBe(join((onPath.env.PATH ?? "").split(":")[0]!, "codex"));
    expect(codexFallbackDirs({ HOME: home })).toEqual([join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]);
    resetCodexCliProbeCache();
  });

  test("热路径只看 PATH 上有没有可执行的 codex（不 spawn）", () => {
    const bin = fakeCodexBin();
    expect(codexQueueAvailable(bin.env)).toBe(true);
    resetCodexCliProbeCache();
    expect(codexQueueAvailable({ PATH: tempDir("ocs-nobin-") })).toBe(false);
    resetCodexCliProbeCache();
  });

  // doctor 才付得起那半秒：真起一次 `codex queue --help` 看有没有 --thread。
  test("codexQueueSupported 能识别出没有 queue 子命令的老 codex", () => {
    expect(codexQueueSupported(fakeCodexBin().env)).toBe(true);
    expect(codexQueueSupported(fakeCodexBin({ queueSupported: false }).env)).toBe(false);
    resetCodexCliProbeCache();
  });
});

describe("codex-queue：宿主解析（tty + GUI 应用）", () => {
  test("解析自己这个进程：tty 与进程表一致，未知 pid 给出 null 而不是抛错", () => {
    const hosts = codexHosts([process.pid, 999_999]);
    const self = hosts.get(process.pid);
    expect(self).toBeDefined();
    // 测试进程可能有 tty 也可能没有（CI 里无控制终端），两种都合法，
    // 但绝不能是 ps 的 "??" 占位符原样透出。
    expect(self!.tty === null || /^\S+$/.test(self!.tty)).toBe(true);
    expect(self!.tty).not.toBe("??");
    expect(hosts.get(999_999)).toEqual({ tty: null, app: null });
  });

  test("空输入不 spawn ps", () => {
    expect(codexHosts([]).size).toBe(0);
  });
});

describe("codex-queue：投递期间目标消失（活性快照的竞态窗口）", () => {
  test("持有者不变=正常；消失或换人=unknown-outcome，绝不当成功", () => {
    expect(classifyQueueOutcome(4242, 4242)).toBeNull();

    const gone = classifyQueueOutcome(4242, null);
    expect(gone?.ok).toBe(false);
    expect(gone && !gone.ok ? gone.reason : null).toBe("unknown-outcome");
    expect(gone && !gone.ok ? gone.detail : "").toContain("exited during delivery");

    const swapped = classifyQueueOutcome(4242, 9001);
    expect(swapped && !swapped.ok ? swapped.reason : null).toBe("unknown-outcome");
    expect(swapped && !swapped.ok ? swapped.detail : "").toContain("4242 → 9001");
  });
});
