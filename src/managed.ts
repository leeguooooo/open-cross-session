// Durable headless runs. The caller never retries an ambiguous launch.
import { attendance, controls, openView, rexPath, watchRun } from "./attend.ts";
import { Database } from "bun:sqlite";
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnDetached } from "./detach.ts";
import { randomUUID, createHash } from "node:crypto";
import { ocsHome } from "./store.ts";

const hosts = ["codex", "claude", "pi"];
type Run = {
  id: string;
  host: string;
  cwd: string;
  prompt: string;
  session: string | null;
  resumed: string | null;
  state: string;
  pid: number | null;
  cancel: number;
  digest: string;
  reply: string | null;
  code: number | null;
  reason: string | null;
};

function group(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function report(db: Database, r: Run) {
  const { prompt, digest, ...out } = r;
  const residual = !!r.pid && group(r.pid);
  if (r.state === "running" && !residual) out.state = "unknown";
  console.log(JSON.stringify({ ...out, residual, ...attendance(db, r.id) }));
}

/** The session and the last answer in Codex's event stream, and whether the turn is over. */
function codexOutput(output: string) {
  let session: string | null = null,
    reply: string | null = null,
    done = false;
  for (const line of output.split("\n")) {
    try {
      const ev = JSON.parse(line);
      if (ev.type === "thread.started" && /^[a-f0-9-]{36}$/.test(ev.thread_id))
        session = ev.thread_id;
      if (ev.type === "item.completed" && ev.item?.type === "agent_message")
        reply = ev.item.text;
      if (ev.type === "turn.completed") done = true;
    } catch {}
  }
  return { session, reply, done };
}

async function worker(db: Database, r: Run) {
  if (
    !db
      .query(
        "UPDATE runs SET state='launching' WHERE id=? AND state='queued' AND cancel=0",
      )
      .run(r.id).changes
  )
    return;
  let session = r.session ?? (r.host === "codex" ? null : randomUUID());
  const args =
    r.host === "claude"
      ? [
          "-p",
          "--output-format",
          "json",
          r.resumed ? "--resume" : "--session-id",
          session!,
        ]
      : r.host === "pi"
        ? ["-p", r.resumed ? "--session" : "--session-id", session!]
        : [
            "exec",
            ...(r.resumed ? ["resume", "--json", session!] : ["--json"]),
          ];
  const env = { ...process.env };
  for (const key of [
    "CODEX_THREAD_ID",
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "PI_SESSION_ID",
    "AGENT_HOST",
    "AGENT_SESSION_ID",
  ])
    delete env[key];
  const runner = process.env.OCS_MANAGED_RUNNER;
  // Start a trusted runner outside the checkout. Its runtime may load cwd-local startup files.
  if (runner) env.OCS_MANAGED_CWD = r.cwd;
  const child = spawnDetached(
    runner || r.host,
    [...(runner ? [r.host] : []), ...args, "--", r.prompt],
    {
      cwd: runner ? dirname(runner) : r.cwd,
      env,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const pid = child.pid;
  let output = "",
    overflow = false,
    answered = false;
  child.stdout!.on("data", (chunk: Buffer) => {
    if (output.length > 8_000_000) overflow = true;
    else {
      output += chunk.toString();
      db.query("update controls set progress=? where id=?").run(
        output.slice(-2048),
        r.id,
      );
      // Codex may take 10 s and more to exit after its answer (session-end hooks). Callers can read the answer now;
      // the state stays "running" until the process group is gone.
      if (r.host === "codex" && !answered && output.includes('"turn.completed"')) {
        const { reply, done } = codexOutput(output);
        if (done) {
          answered = true;
          if (reply)
            db.query("update runs set reply=? where id=? and state='running'").run(reply, r.id);
        }
      }
    }
  });
  child.stdout!.setEncoding("utf8");
  const closed = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code));
  });
  db.query("UPDATE runs SET state='running',pid=?,session=? WHERE id=?").run(
    pid ?? null,
    session,
    r.id,
  );
  let attempts = 0;
  const cancelled = () =>
    !!(db.query("SELECT cancel FROM runs WHERE id=?").get(r.id) as Run).cancel;
  let held = false;
  const signal = () => {
    const requested =
      (db.query("select paused from controls where id=?").get(r.id) as any)
        ?.paused === 1 && !cancelled();
    if (pid && held !== requested) {
      try {
        process.kill(-pid, requested ? "SIGSTOP" : "SIGCONT");
        held = requested;
      } catch {}
    }
    if (pid && cancelled() && group(pid)) {
      try {
        process.kill(-pid, ++attempts > 12 ? "SIGKILL" : "SIGTERM");
      } catch {}
    }
  };
  const timer = setInterval(signal, 200);
  const code = await closed;
  for (let i = 0; pid && group(pid) && i < 20; i++) await Bun.sleep(200);
  clearInterval(timer);
  let reply: string | null = null;
  if (!overflow && r.host === "pi") reply = output.trim();
  if (!overflow && r.host === "claude") {
    try {
      const result = JSON.parse(output);
      if (!result.is_error) reply = result.result;
    } catch {}
  }
  if (!overflow && r.host === "codex") {
    const read = codexOutput(output);
    session = read.session ?? session;
    reply = read.reply;
  }
  const state =
    pid && group(pid)
      ? "unknown"
      : cancelled()
        ? "cancelled"
        : code === 0 && typeof reply === "string" && reply
          ? "ended"
          : "failed";
  db.query(
    "UPDATE runs SET state=?,session=?,reply=?,code=?,reason=?,prompt='' WHERE id=?",
  ).run(
    state,
    session,
    typeof reply === "string" ? reply : null,
    code,
    overflow ? "output-limit" : !pid ? "spawn-error" : state,
    r.id,
  );
}

export async function managed(cmd: string, args: string[], self: string[]) {
  const sep = args.indexOf("--");
  const flags = sep < 0 ? args : args.slice(0, sep);
  if (
    cmd === "spawn"
      ? !flags.includes("--run-id")
      : ![
          "resume",
          "status",
          "result",
          "cancel",
          "capabilities",
          "attend",
          "background",
          "watch-run",
          "_managed",
        ].includes(cmd)
  )
    return false;
  if (cmd === "capabilities") {
    console.log(
      JSON.stringify({
        version: 1,
        rex: !!rexPath(),
        managed: process.platform !== "win32",
        hosts: hosts.map((host) => ({
          host,
          installed: !!Bun.which(host),
          resume: true,
          modes: ["default"],
        })),
      }),
    );
    return true;
  }
  if (process.platform === "win32")
    throw Error("Managed runs require POSIX process groups");
  if (cmd === "watch-run" && args[2]) process.env.OCS_HOME = args[2];
  const home = join(ocsHome(), "managed");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new Database(join(home, "runs.sqlite"), { create: true });
  db.run("PRAGMA busy_timeout=5000");
  db.run(`CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,host TEXT,cwd TEXT,prompt TEXT,digest TEXT,
    resumed TEXT UNIQUE,session TEXT,state TEXT DEFAULT 'queued',pid INTEGER,cancel INTEGER DEFAULT 0,
    reply TEXT,code INTEGER,reason TEXT)`);
  controls(db);
  const get = (id: string) =>
    db.query("SELECT * FROM runs WHERE id=?").get(id) as Run | null;
  try {
    if (cmd === "spawn" || cmd === "resume") {
      const target = flags.shift();
      const options: Record<string, string> = {};
      while (flags.length) {
        const key = flags.shift()!,
          v = flags.shift();
        if (
          !["--host", "--run-id", "--via"].includes(key) ||
          !v ||
          options[key]
        )
          throw Error("invalid managed option");
        options[key] = v;
      }
      const id = options["--run-id"],
        prompt = args.slice(sep + 1).join(" ");
      if (
        !target ||
        !id ||
        !/^[\w.-]{1,128}$/.test(id) ||
        sep < 1 ||
        !prompt.trim()
      )
        throw Error("expected <target> --run-id <id> -- <task>");
      const via = options["--via"] ?? "headless";
      if (!["headless", "rex", "auto"].includes(via))
        throw Error("expected rex, auto or headless");
      const prior = cmd === "resume" ? get(target) : null;
      if (
        cmd === "resume" &&
        (!prior?.session || prior.state !== "ended" || options["--host"])
      )
        throw Error("cannot resume this run");
      const cwd = prior?.cwd ?? realpathSync(target),
        host = prior?.host ?? options["--host"] ?? "codex";
      if (!hosts.includes(host)) throw Error("unsupported host");
      const digest = createHash("sha256")
        .update(JSON.stringify([cwd, host, prompt, prior?.id]))
        .digest("hex");
      const inserted = db
        .query(
          "INSERT INTO runs(id,host,cwd,prompt,digest,resumed,session) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
        )
        .run(
          id,
          host,
          cwd,
          prompt,
          digest,
          prior?.id ?? null,
          prior?.session ?? null,
        );
      if (get(id)!.digest !== digest) throw Error("run id conflict");
      db.query("insert or ignore into controls(id) values(?)").run(id);
      if (inserted.changes) {
        const sub = spawnDetached(
          self[0]!,
          [...self.slice(1), "_managed", id],
          { stdio: "ignore" },
        );
        sub.on("error", () => {});
        sub.unref();
        if (via === "rex" || (via === "auto" && rexPath())) {
          try {
            openView(db, id, self);
          } catch {
            console.error("Rex unavailable. Run continues in background.");
          }
        }
      }
      report(db, get(id)!);
    } else {
      const id = args[0]!,
        r = id && get(id);
      if (!r) throw Error("unknown run");
      if (cmd === "watch-run") await watchRun(db, id, args[1]);
      else if (cmd === "attend")
        console.log(JSON.stringify({ id, rex: openView(db, id, self) }));
      else if (cmd === "background") {
        db.transaction(() => {
          db.query("delete from requests where id=?").run(id);
          db.query("update controls set viewer=null,paused=0 where id=?").run(
            id,
          );
        }).immediate();
        report(db, r);
      } else if (cmd === "_managed") await worker(db, r);
      else {
        if (cmd === "cancel") {
          db.query(
            "UPDATE runs SET cancel=1,state=CASE WHEN state='queued' THEN 'cancelled' ELSE state END WHERE id=? AND state IN ('queued','launching','running')",
          ).run(id);
          for (
            let n = 0;
            n < 60 && ["running", "launching"].includes(get(id)!.state);
            n++
          )
            await Bun.sleep(100);
          const end = get(id)!;
          if (
            ["launching", "running", "unknown"].includes(end.state) ||
            (end.pid && group(end.pid))
          )
            process.exitCode = 2;
        }
        report(db, get(id)!);
      }
    }
  } finally {
    db.close();
  }
  return true;
}
