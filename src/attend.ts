// A terminal is a controller, never a second owner of the model process.
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { ocsHome } from "./store.ts";

export function rexPath() {
  const candidate =
    "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
  return Bun.which("rex") ?? (existsSync(candidate) ? candidate : null);
}
export function controls(db: Database) {
  db.run(
    "CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, token TEXT)",
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS viewers(token TEXT PRIMARY KEY,beat INTEGER)",
  );

  db.run(
    "CREATE TABLE IF NOT EXISTS controls(id TEXT PRIMARY KEY,viewer TEXT,paused INTEGER DEFAULT 0,progress TEXT)",
  );
}
export function attendance(db: Database, id: string) {
  const row = db
    .query(
      "select c.paused,c.viewer,h.beat from controls c left join viewers h on c.viewer=h.token where c.id=?",
    )
    .get(id) as {
    paused: number;
    viewer: string | null;
    beat: number | null;
  } | null;
  return {
    attended: !!row?.viewer && !!row.beat && Date.now() - row.beat < 5000,
    pauseRequested: row?.paused === 1,
  };
}
export function openView(db: Database, id: string, self: string[]) {
  const rex = rexPath();
  if (!rex)
    throw Error("Rex unavailable. Run ocs watch-run " + id + " in a terminal");
  const viewer = randomUUID();
  // Do not retire a healthy console if Rex fails to start its replacement.
  db.query("insert or replace into requests values(?,?)").run(id, viewer);
  const res = spawnSync(
    rex,
    [
      "new",
      "ocs-run-" + id.slice(0, 8),
      "--json",
      "--shell=none",
      "--",
      ...self,
      "watch-run",
      id,
      viewer,
      ocsHome(),
    ],
    { encoding: "utf8", timeout: 10000 },
  );
  if (res.status !== 0)
    throw Error("Rex launch unconfirmed. Check ocs status " + id);
  const { session_id } = JSON.parse(res.stdout);
  return session_id;
}
export async function watchRun(db: Database, id: string, viewer?: string) {
  const token = viewer ?? randomUUID();
  const claimed = db
    .transaction(() => {
      if (
        viewer &&
        !db.query("delete from requests where id=? and token=?").run(id, viewer)
          .changes
      )
        return false;
      if (!viewer) db.query("delete from requests where id=?").run(id);
      db.query("update controls set viewer=? where id=?").run(token, id);
      return true;
    })
    .immediate();
  if (!claimed) return;
  const beat = db.query(
    "insert or replace into viewers(token,beat) values(?,?)",
  );
  const read = db.query(
    "select state,reply,viewer,paused,progress from runs join controls using(id) where id=?",
  );
  const rl = createInterface({
    input: process.stdin,
    terminal: !!process.stdin.isTTY,
  });
  let done = false;
  const leave = () => {
    if (done) return;
    done = true;
    db.query("delete from viewers where token=?").run(token);
    db.query(
      "update controls set viewer=null,paused=0 where id=? and viewer=?",
    ).run(id, token);
  };
  rl.on("close", leave);
  rl.on("line", (line) => {
    const command = line.trim();
    if (command === "detach") leave();
    if (command === "pause" || command === "continue")
      db.query("update controls set paused=? where id=? and viewer=?").run(
        Number(command === "pause"),
        id,
        token,
      );
    if (command === "cancel " + id)
      db.query(
        "update runs set cancel=1 where id=? and exists(select 1 from controls where id=? and viewer=?)",
      ).run(id, id, token);
  });
  console.log("OCS " + id + " · pause / continue / detach / cancel " + id);
  let last = "";
  try {
    while (!done) {
      const row = read.get(id) as any;
      if (!row || row.viewer !== token) break;
      beat.run(token, Date.now());
      const text = JSON.stringify({
        state: row.state,
        paused: !!row.paused,
        progress: row.progress,
        reply: row.reply,
      });
      if (text !== last) console.log(text);
      last = text;
      if (!["queued", "launching", "running"].includes(row.state)) break;
      await Bun.sleep(300);
    }
  } finally {
    leave();
    rl.close();
  }
}
