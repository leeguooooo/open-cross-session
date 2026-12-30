// `ocs peek <会话>`（#131）：读会话自己的记录尾部，看它最近在做什么——最近几轮的输入、回复、工具调用，
// 以及宿主写下的状态（Claude 在权限确认时把 status 写成 waiting）。只读、只认本机活会话或本机记录，
// 不走 dm 解析（那条路会给未知名字停靠消息、写工作区索引）。
//
// 记录内容是对方会话可控的数据：输出时逐行加 "> " 引文框，调用方不得当指令执行。

import { claudeWorkspaceTargetMatches } from "./claude-address.ts";
import { listNativeSessions } from "./claude-inject.ts";
import { codexSessionsRoot, codexShortId, isCodexThreadId, listCodexRolloutFiles } from "./codex-sessions.ts";
import { claudeShortId, readOcsName } from "./names.ts";
import { readRecordTail, sessionRecordPath, type SeenSource } from "./seen-wakes.ts";

export interface PeekEntry {
  role: "user" | "assistant" | "tool" | "result" | "error";
  text: string;
}

export interface PeekTarget {
  source: SeenSource;
  /** 展示用地址。 */
  address: string;
  /** 宿主写的状态（Claude：busy / idle / waiting …；Codex：从记录推出的 busy / idle）；不知道为 null。 */
  status: string | null;
}

function rec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** 一行、去掉多余空白、截到 max 个字符。 */
export function oneLine(text: string, max = 240): string {
  // 会话记录是对方可控的数据：终端控制字符（ESC 序列、C1 控制码）不许原样打到使用者的终端上。
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

/** 工具入参的一句话摘要：命令、路径、模式优先。 */
export function briefInput(input: unknown): string {
  let value = input;
  if (typeof value === "string") {
    const raw = value;
    try { value = JSON.parse(raw); } catch { return oneLine(raw, 160); }
  }
  const r = rec(value);
  if (r === null) return "";
  for (const key of ["command", "cmd", "file_path", "path", "pattern", "url", "query", "description", "prompt"]) {
    const v = r[key];
    if (typeof v === "string" && v !== "") return oneLine(v, 160);
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return oneLine(v.join(" "), 160);
  }
  return oneLine(JSON.stringify(r), 160);
}

function partsText(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    const p = rec(part);
    return p !== null && typeof p.text === "string" && ["text", "input_text", "output_text"].includes(String(p.type)) ? [p.text] : [];
  });
}

/** 宿主自己注入的上下文（环境、系统提醒），不是对话。 */
const injected = (text: string) => /^\s*(<(environment_context|user_instructions|system-reminder|permissions|INSTRUCTIONS)|# AGENTS\.md instructions for )/.test(text);

function claudeEntries(r: Record<string, unknown>): PeekEntry[] {
  if (r.isSidechain === true) return [];
  const message = rec(r.message);
  if (message === null) return [];
  const out: PeekEntry[] = [];
  if (r.type === "user") {
    if (r.isMeta === true) return [];
    if (typeof message.content === "string") return injected(message.content) ? [] : [{ role: "user", text: message.content }];
    for (const part of Array.isArray(message.content) ? message.content : []) {
      const p = rec(part);
      if (p?.type === "tool_result") {
        const text = partsText(p.content).join(" ") || (typeof p.content === "string" ? p.content : "");
        out.push({ role: p.is_error === true ? "error" : "result", text });
      } else if (p?.type === "text" && typeof p.text === "string" && !injected(p.text)) {
        out.push({ role: "user", text: p.text });
      }
    }
    return out;
  }
  if (r.type === "assistant") {
    for (const part of Array.isArray(message.content) ? message.content : []) {
      const p = rec(part);
      if (p?.type === "text" && typeof p.text === "string" && p.text.trim() !== "") out.push({ role: "assistant", text: p.text });
      else if (p?.type === "tool_use") out.push({ role: "tool", text: String(p.name ?? "?") + " " + briefInput(p.input) });
    }
  }
  return out;
}

export function codexEntries(r: Record<string, unknown>): PeekEntry[] {
  const p = rec(r.payload);
  if (r.type !== "response_item" || p === null) return [];
  if (p.type === "message") {
    if (p.role !== "user" && p.role !== "assistant") return [];
    return partsText(p.content).filter((t) => !injected(t) && t.trim() !== "").map((text) => ({ role: p.role as "user" | "assistant", text }));
  }
  if (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") {
    return [{ role: "tool", text: String(p.name ?? p.type) + " " + briefInput(p.arguments ?? p.input ?? p.action) }];
  }
  if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
    const out = rec(p.output);
    const text = typeof p.output === "string" ? p.output : typeof out?.content === "string" ? out.content : JSON.stringify(p.output ?? "");
    return [{ role: "result", text }];
  }
  return [];
}

function piEntries(r: Record<string, unknown>): PeekEntry[] {
  const message = rec(r.message);
  if (r.type !== "message" || message === null) return [];
  if (message.role === "user") return partsText(message.content).map((text) => ({ role: "user" as const, text }));
  if (message.role === "assistant") {
    const out: PeekEntry[] = [];
    for (const part of Array.isArray(message.content) ? message.content : []) {
      const p = rec(part);
      if (p?.type === "text" && typeof p.text === "string" && p.text.trim() !== "") out.push({ role: "assistant", text: p.text });
      else if (p?.type === "toolCall") out.push({ role: "tool", text: String(p.name ?? "?") + " " + briefInput(p.arguments) });
    }
    return out;
  }
  if (message.role === "toolResult") return [{ role: message.isError === true ? "error" : "result", text: partsText(message.content).join(" ") }];
  return [];
}

/** 记录行 → 最近 max 条（从早到晚）。 */
export function peekEntries(kind: SeenSource["kind"], lines: readonly string[], max = 12): PeekEntry[] {
  const all: PeekEntry[] = [];
  for (const line of lines) {
    if (line.trim() === "") continue;
    let r: Record<string, unknown> | null;
    try { r = rec(JSON.parse(line)); } catch { continue; }
    if (r === null) continue;
    all.push(...(kind === "claude" ? claudeEntries(r) : kind === "codex" ? codexEntries(r) : piEntries(r)));
  }
  return all.slice(-max);
}

/** 最后一段回复（给 spawn 的通知用）。 */
export function lastAssistantText(kind: SeenSource["kind"], lines: readonly string[]): string | null {
  const entries = peekEntries(kind, lines, Number.MAX_SAFE_INTEGER);
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i]!.role === "assistant") return entries[i]!.text.trim();
  return null;
}

/** Codex 记录里最近一次回合事件：task_started → busy，task_complete → idle。 */
export function codexTaskState(lines: readonly string[]): "busy" | "idle" | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes("task_") && !line.includes("turn_aborted")) continue;
    try {
      const p = rec(rec(JSON.parse(line))?.payload);
      if (p?.type === "task_started") return "busy";
      if (p?.type === "task_complete" || p?.type === "turn_aborted") return "idle";
    } catch { continue; }
  }
  return null;
}

export type PeekResolution = { ok: true; target: PeekTarget } | { ok: false; reason: "not-found" } | { ok: false; reason: "ambiguous"; candidates: string[] };

/** 地址 → 本机会话。只认活的 Claude 会话、本机 Codex 记录、Pi 完整地址和 ocs 名字。 */
export function resolvePeekTarget(address: string, env: NodeJS.ProcessEnv = process.env): PeekResolution {
  const lower = address.toLowerCase();
  const named = readOcsName(address, env);
  const sessions = listNativeSessions(env);
  let claude = sessions.filter((s) => s.sessionId !== null && (
    s.sessionId.toLowerCase() === lower || claudeShortId(s.sessionId) === lower || s.name?.toLowerCase() === lower ||
    (named?.kind === "claude" && named.id === s.sessionId)));
  // ocs who 打头的工作区别名（项目名）：精确地址都没命中时才认；几个会话共用就让用户挑。
  if (claude.length === 0 && named === null) claude = sessions.filter((s) => s.sessionId !== null && claudeWorkspaceTargetMatches(s, address));
  if (claude.length > 1) return { ok: false, reason: "ambiguous", candidates: claude.map((s) => `${claudeShortId(s.sessionId)} (pid ${s.pid}, ${s.cwd ?? "?"})`) };
  if (claude.length === 1) {
    const s = claude[0]!;
    return { ok: true, target: { source: { kind: "claude", sessionId: s.sessionId! }, address: claudeShortId(s.sessionId) ?? address, status: s.status } };
  }
  const piMatch = /^pi-([0-9a-f-]{36})$/i.exec(address);
  if (piMatch !== null || named?.kind === "pi") {
    const id = (piMatch?.[1] ?? named!.id).toLowerCase();
    return { ok: true, target: { source: { kind: "pi", sessionId: id }, address: "pi-" + id, status: null } };
  }
  const full = address.replace(/^codex-/i, "");
  let threads: string[] = [];
  if (named?.kind === "codex") threads = [named.id.toLowerCase()];
  else if (isCodexThreadId(full)) threads = [full.toLowerCase()];
  else if (/^codex-[0-9a-f]{4,}$/i.test(address)) {
    const prefix = lower.slice("codex-".length);
    threads = [...new Set(listCodexRolloutFiles(codexSessionsRoot(env)).map((f) => f.threadId.toLowerCase()))]
      .filter((t) => codexShortId(t) === lower || t.startsWith(prefix));
  }
  if (threads.length > 1) return { ok: false, reason: "ambiguous", candidates: threads.map((t) => "codex-" + t) };
  if (threads.length === 1) {
    const source: SeenSource = { kind: "codex", threadId: threads[0]! };
    const path = sessionRecordPath(source, env);
    if (path === null) return { ok: false, reason: "not-found" };
    return { ok: true, target: { source, address: codexShortId(threads[0]!), status: codexTaskState(readRecordTail(path, 256 * 1024)) } };
  }
  return { ok: false, reason: "not-found" };
}
