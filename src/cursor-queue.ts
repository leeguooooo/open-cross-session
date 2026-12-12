// Execution state of the Cursor receiver, never OCS sequence numbers: channel logs own seq.
// Same shape as src/agy-queue.ts; kept separate so neither receiver can touch the other's jobs.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { CURSOR_TARGET, cursorDir, type CursorJobInput } from "./cursor.ts";
import { readMessages } from "./store.ts";

export type CursorJobState = "queued" | "running" | "interrupted" | "completed" | "failed";
export interface CursorJob extends CursorJobInput { id: string; state: CursorJobState; response: string | null; }
interface JobRow { id: string; input: string; state: CursorJobState; response: string | null; }

export function cursorPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export function ensureCursorDirectory(env: NodeJS.ProcessEnv): string {
  const dir = cursorDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0) ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("cursor directory must be private and owned by this user");
  return dir;
}

export class CursorQueue {
  readonly database: Database;
  constructor(readonly env: NodeJS.ProcessEnv) {
    const path = join(ensureCursorDirectory(env), "jobs.sqlite3");
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0) ||
          (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("unsafe cursor database");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    this.database = new Database(path, { create: true, strict: true });
    chmodSync(path, 0o600);
    this.database.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS runtime (id INTEGER PRIMARY KEY CHECK(id=1), configuration TEXT NOT NULL, child INTEGER);
      CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL, token TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, input TEXT NOT NULL, state TEXT NOT NULL,
        created REAL NOT NULL, response TEXT, reply_state TEXT NOT NULL DEFAULT 'pending', reply_code INTEGER);
      CREATE TABLE IF NOT EXISTS chats (channel TEXT NOT NULL, cwd TEXT NOT NULL, chat TEXT NOT NULL, PRIMARY KEY (channel, cwd));`);
  }
  claim(pid: number, token: string, configuration = ""): void {
    this.database.transaction(() => {
      const owner = this.database.query<{ pid: number; token: string }, []>("SELECT pid,token FROM lease WHERE id=1").get();
      if (owner !== null && cursorPidAlive(owner.pid)) throw new Error("cursor worker already running");
      const prior = this.database.query<{ configuration: string; child: number | null }, []>(
        "SELECT configuration,child FROM runtime WHERE id=1").get();
      if (prior?.child && (cursorPidAlive(prior.child) || (process.platform !== "win32" && cursorPidAlive(-prior.child)))) {
        throw new Error("previous Cursor task is still running; wait for it before restarting");
      }
      if ((prior?.configuration ?? "") !== configuration && this.database.query(
        "SELECT 1 FROM jobs WHERE state IN ('queued','running','interrupted') OR reply_state='pending' LIMIT 1").get()) {
        throw new Error("pending Cursor jobs require the previous workspace and options");
      }
      this.database.query("INSERT OR REPLACE INTO runtime VALUES (1,?,NULL)").run(configuration);
      this.database.query("INSERT OR REPLACE INTO lease VALUES (1,?,?)").run(pid, token);
    }).immediate();
  }
  trackChild(pid: number | null): void {
    this.database.query("UPDATE runtime SET child=? WHERE id=1").run(pid);
  }
  release(token: string): void { this.database.query("DELETE FROM lease WHERE token=?").run(token); }
  recover(interruptedMessage: string): void {
    this.database.transaction(() => {
      this.database.query("UPDATE jobs SET state='interrupted',response=?,reply_state='pending' WHERE state='running'").run(interruptedMessage);
      this.database.query("UPDATE jobs SET reply_state='unknown' WHERE reply_state='sending'").run();
    })();
  }
  submit(input: CursorJobInput): string {
    // Reject fabricated references rather than running a prompt with no committed OCS message.
    const parent = readMessages(input.channel, { since: input.seq - 1, env: this.env }).find((message) => message.seq === input.seq);
    if (parent === undefined || parent.from === CURSOR_TARGET) throw new Error("message missing or self wake");
    const id = createHash("sha256").update(`${input.channel}\0${input.seq}`).digest("hex").slice(0, 24);
    this.database.query("INSERT OR IGNORE INTO jobs (id,input,state,created) VALUES (?,?,'queued',?)").run(id, JSON.stringify(input), Date.now());
    return id; // committed; a repeated wake maps to this same job
  }
  next(): CursorJob | null {
    return this.database.transaction(() => {
      const row = this.database.query<JobRow, []>(`SELECT id,input,state,response FROM jobs WHERE state IN ('queued','interrupted')
        OR (state IN ('completed','failed') AND reply_state='pending') ORDER BY rowid LIMIT 1`).get();
      if (row === null) return null;
      // Marked running before the CLI is started, so a crash can never run it twice.
      if (row.state === "queued") this.database.query("UPDATE jobs SET state='running' WHERE id=?").run(row.id);
      return { ...(JSON.parse(row.input) as CursorJobInput), id: row.id, state: row.state, response: row.response };
    }).immediate();
  }
  complete(id: string, success: boolean, response: string): void {
    this.database.query("UPDATE jobs SET state=?,response=? WHERE id=?").run(success ? "completed" : "failed", response, id);
  }
  beginReply(id: string): boolean {
    return this.database.query("UPDATE jobs SET reply_state='sending' WHERE id=? AND reply_state='pending'").run(id).changes === 1;
  }
  finishReply(id: string, code: number): void {
    this.database.query("UPDATE jobs SET reply_state=?,reply_code=? WHERE id=?").run(code === 0 ? "accepted" : "unknown", code, id);
  }
  /**
   * The chat this receiver created for a channel in this workspace. Only chats minted by create-chat
   * are stored; a receiver restarted on another workspace starts a new chat rather than carry context over.
   */
  chat(channel: string, cwd: string): string | null {
    return this.database.query<{ chat: string }, [string, string]>("SELECT chat FROM chats WHERE channel=? AND cwd=?").get(channel, cwd)?.chat ?? null;
  }
  saveChat(channel: string, cwd: string, id: string): void {
    this.database.query("INSERT OR REPLACE INTO chats VALUES (?,?,?)").run(channel, cwd, id);
  }
  close(): void { this.database.close(); }
}
