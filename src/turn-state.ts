// 会话最近一轮的样子（#150 / #154）：谁起的头、最后说了什么、自己报的状态，以及最近一条真人输入。
//
// 只读宿主自己的记录。Claude 给每条输入写了来源（origin.kind：human / peer / task-notification …）；旧记录
// 没有。Codex 的记录分不出 `codex queue` 送来的和用户亲手打的，一律当不知道，不猜。
// `[ocs-status: …]` 是对方会话自己写的一行，只当数据用，不是授权。

import type { SeenSource } from "./seen-wakes.ts";
import { codexEntries } from "./peek.ts";

export type TurnStatus = "done" | "needs-user" | "blocked" | "unknown";

export interface LastTurn {
  /** 这一轮最后一条回复的标识：变了就是又跑完了一轮。还没跑完为 null。 */
  id: string | null;
  startedAt: number | null;
  /** 这一轮里有用户亲手输入的内容（只有 Claude 的记录能证明）。 */
  human: boolean;
  reply: string | null;
}

const STATUS_RE = /^[\s>*_`-]*\[ocs-status:\s*(done|needs-user|blocked)\s*\][\s*_`]*[:：—-]?\s*(.*?)[\s*_`]*$/i;

/** 回复的最后一个非空行。没写、写在别处、写错了都是 unknown，绝不从正文猜。 */
export function parseTurnStatus(reply: string | null): { status: TurnStatus; why: string } {
  const last = (reply ?? "").split("\n").filter((line) => line.trim() !== "").at(-1) ?? "";
  const match = STATUS_RE.exec(last);
  return match === null ? { status: "unknown", why: "" } : { status: match[1]!.toLowerCase() as TurnStatus, why: match[2]!.slice(0, 300) };
}

const record = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;

function parse(lines: readonly string[]): Record<string, unknown>[] {
  return lines.flatMap((line) => {
    if (line.trim() === "") return [];
    try {
      const r = record(JSON.parse(line));
      return r === null || r.isSidechain === true ? [] : [r];
    } catch { return []; }
  });
}

interface Input { at: number | null; origin: string | null; source: string | null; text: string; queued: boolean }

/** 一行 Claude 记录是不是输入（工具结果、宿主自己塞的上下文、压缩摘要都不算）。 */
function claudeInput(r: Record<string, unknown>): Input | null {
  const at = typeof r.timestamp === "string" && Number.isFinite(Date.parse(r.timestamp)) ? Date.parse(r.timestamp) : null;
  const originOf = (value: unknown) => typeof record(value)?.kind === "string" ? record(value)!.kind as string : null;
  const attachment = record(r.attachment);
  if (r.type === "attachment" && attachment?.type === "queued_command") {
    return { at, origin: originOf(attachment.origin), source: "queued", text: typeof attachment.prompt === "string" ? attachment.prompt : "", queued: true };
  }
  if (r.type !== "user" || r.isCompactSummary === true) return null;
  const content = record(r.message)?.content;
  const parts = Array.isArray(content) ? content.map(record) : [];
  if (parts.some((p) => p?.type === "tool_result")) return null;
  const text = typeof content === "string" ? content : parts.flatMap((p) => typeof p?.text === "string" ? [p.text] : []).join("\n");
  // 打断记录、本地命令的输出不是输入；旧版宿主没给别的会话发来的消息标来源，按它自己的引导语认。
  if (/^(\[Request interrupted|<local-command-std)/.test(text)) return null;
  const origin = originOf(r.origin) ?? (/^(Another Claude session sent a message:|<cross-session-message|<channel )/.test(text) ? "peer" : null);
  if (r.isMeta === true && origin === null) return null;
  return { at, origin, source: typeof r.promptSource === "string" ? r.promptSource : null, text, queued: false };
}

/** `spawnPrompt`：ocs spawn 开会话时传进去的任务，宿主也记成 typed，但不是用户打的。 */
const isSpawnPrompt = (input: Input, spawnPrompt: string | null) => spawnPrompt !== null && input.text.trim() === spawnPrompt.trim();
const isHuman = (input: Input, spawnPrompt: string | null) => input.origin === "human" && !isSpawnPrompt(input, spawnPrompt);

export function lastTurn(kind: "claude" | "codex", lines: readonly string[], spawnPrompt: string | null = null): LastTurn {
  if (kind === "codex") {
    let id: string | null = null;
    let startedAt: number | null = null;
    let reply: string | null = null;
    for (const r of parse(lines)) {
      const p = record(r.payload);
      const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
      if (r.type === "response_item" && p?.role === "assistant") {
        reply = codexEntries(r).at(-1)?.text.trim() ?? reply;
      }
      if (p?.type === "task_started") { reply = null; id = null; startedAt = Number.isFinite(at) ? at : null; }
      if (p?.type === "task_complete" || p?.type === "turn_aborted") id = `${String(p.turn_id ?? "")}@${String(r.timestamp ?? "")}`;
    }
    return { id, startedAt, human: false, reply };
  }
  let turn: LastTurn = { id: null, startedAt: null, human: false, reply: null };
  for (const r of parse(lines)) {
    const input = claudeInput(r);
    if (input !== null) {
      if (turn.id !== null || turn.startedAt === null) turn = { id: null, startedAt: input.at, human: false, reply: null };
      if (isHuman(input, spawnPrompt)) turn.human = true;
      continue;
    }
    if (r.type !== "assistant") continue;
    const message = record(r.message);
    const text = (Array.isArray(message?.content) ? message.content : []).map(record)
      .flatMap((p) => p?.type === "text" && typeof p.text === "string" && p.text.trim() !== "" ? [p.text] : []).join("\n");
    if (text !== "") turn.reply = text.trim();
    const reason = message?.stop_reason;
    turn.id = reason === "end_turn" || reason === "stop_sequence" || reason === "max_tokens" || reason === "refusal" ? String(r.uuid ?? message?.id ?? r.timestamp) : null;
  }
  return turn;
}

export type LastHuman =
  | { known: true; at: string | null; source: string | null; text: string }
  /** none：有来源标记，但读到的这一段里没有真人输入；unknown：这份记录分不出来。 */
  | { known: false; reason: "none" | "unknown" };

/** 最近一条在那个会话里亲手输入的内容。只供查看：代打（例如 rex send-key）看起来也一样，不能当授权。 */
export function lastHumanInput(kind: SeenSource["kind"], lines: readonly string[], spawnPrompt: string | null = null): LastHuman {
  if (kind !== "claude") return { known: false, reason: "unknown" };
  const inputs = parse(lines).flatMap((r) => { const input = claudeInput(r); return input === null ? [] : [input]; });
  // 最近一条输入没有来源标记：它可能就是真人打的，不能跳过它去报更早的一条。
  const last = inputs.map((i) => isHuman(i, spawnPrompt)).lastIndexOf(true);
  if (inputs.slice(last + 1).some((i) => i.origin === null && !isSpawnPrompt(i, spawnPrompt))) return { known: false, reason: "unknown" };
  const hit = inputs[last];
  if (hit === undefined) return { known: false, reason: inputs.length === 0 ? "unknown" : "none" };
  return { known: true, at: hit.at === null ? null : new Date(hit.at).toISOString(), source: hit.source, text: hit.text };
}
