// How often one session may call a message to another one urgent (docs/wake-protocol.md §8.1). Past the limit it is sent
// like any other: a session that calls everything urgent gets nothing by it. One small file for each pair.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireLock, ocsHome } from "./store.ts";

export const URGENT_PER_HOUR = 2;
const HOUR = 60 * 60_000;

function change<T>(by: string, to: string, env: NodeJS.ProcessEnv, now: number, fn: (used: number[]) => { used: number[]; value: T }): T {
  const dir = join(ocsHome(env), "urgent");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, createHash("sha256").update(JSON.stringify([by, to])).digest("hex").slice(0, 40) + ".json");
  const unlock = acquireLock(path + ".lock", env);
  try {
    let had: unknown;
    try { had = JSON.parse(readFileSync(path, "utf8")); } catch { /* none yet, or broken: starts anew */ }
    const { used, value } = fn((Array.isArray(had) ? had : []).filter((at): at is number => typeof at === "number" && at <= now && now - at < HOUR));
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(used), { mode: 0o600 });
    renameSync(tmp, path);
    return value;
  } finally {
    unlock();
  }
}

/** Counts one. False: the limit is reached. */
export const takeUrgent = (by: string, to: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): boolean =>
  change(by, to, env, now, (used) => used.length >= URGENT_PER_HOUR ? { used, value: false } : { used: [...used, now], value: true });

/** It surely did not get there: it does not count. */
export const returnUrgent = (by: string, to: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): void =>
  change(by, to, env, now, (used) => ({ used: used.slice(0, -1), value: undefined }));
