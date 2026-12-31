// `ocs delivery <channel> <seq>`（#172）：发出去的一条现在到哪了。给叫醒会话的程序用，只读，不改任何记账。
// 「已交出」是宿主收下了，不是对方读了（铁律 4）。

import { readMessages, readReceipts, type OcsReceiptStatus } from "./store.ts";
import { codexDeferredAt } from "./codex-defer.ts";
import { queuedAt } from "./wake-queue.ts";

export type DeliveryState = "waiting" | "sending" | "held" | "handed" | "not-delivered" | "unknown" | "none";
export interface DeliveryTarget { to: string; state: DeliveryState; at?: string; due?: string; detail?: string }
export interface Delivery { channel: string; seq: number; state: DeliveryState; targets: DeliveryTarget[] }

const OF: Record<OcsReceiptStatus, DeliveryState> = {
  accepted: "handed", delivered: "handed", held: "held", refused: "not-delivered", dropped: "not-delivered",
  denied: "not-delivered", expired: "not-delivered", unknown: "unknown",
};
/** 几个目标不一样时，整体说最没到的那个。 */
const ORDER: readonly DeliveryState[] = ["waiting", "sending", "held", "not-delivered", "unknown", "handed"];

/** null：频道里没有这条。none：没有唤醒的记录（对方不在线、用了 --no-wake，或宿主不留回执）。 */
export function deliveryOf(channel: string, seq: number, env: NodeJS.ProcessEnv = process.env): Delivery | null {
  if (!readMessages(channel, { env }).some((m) => m.seq === seq)) return null;
  // 先看清单、后看回执：中间送到了，看见的就是回执。
  const queued = queuedAt(channel, seq, env).map((q): DeliveryTarget => ({ to: q.to, state: q.state, ...(q.due === undefined ? {} : { due: new Date(q.due).toISOString() }) }));
  // Codex 忙的时候并进它自己的积压，等这一轮结束。
  for (const thread of codexDeferredAt(channel, seq, env)) queued.push({ to: `codex-${thread}`, state: "waiting" });
  const receipts = (readReceipts(channel, { env }).get(seq) ?? []).map((r): DeliveryTarget => ({ to: r.to, state: OF[r.status], at: r.ts, ...(r.detail === undefined ? {} : { detail: r.detail }) }));
  const targets = [...receipts, // 正在发、结果不明的，有了回执就以回执为准。还在等的一定没送到：同名的是另一个会话。
    ...queued.filter((q) => q.state === "waiting" || !receipts.some((r) => r.to === q.to))];
  return { channel, seq, state: ORDER.find((s) => targets.some((t) => t.state === s)) ?? "none", targets };
}
