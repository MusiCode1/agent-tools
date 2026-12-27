import { readFileSync, writeSync } from "node:fs";
import type { HookInput, HookOutcome, JsonRecord, Vendor } from "./types.ts";

export function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) break;
    offset += written;
  }
}

export function readStdinUtf8(): string {
  try {
    if (process.stdin.isTTY) return "";
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function asRecord(value: unknown): JsonRecord | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as JsonRecord;
  }
  return null;
}

export function detectVendor(payload: JsonRecord): Vendor {
  if (Object.prototype.hasOwnProperty.call(payload, "cursor_version")) {
    return "cursor";
  }
  const ev = asString(payload.hook_event_name);
  if (ev.length > 0) {
    const ch = ev.charCodeAt(0);
    if (ch >= 97 && ch <= 122) return "cursor";
  }
  return "claude";
}

export function extractCommand(payload: JsonRecord): string {
  const ti = asRecord(payload.tool_input);
  if (ti !== null) {
    const tiCmd = asString(ti.command);
    if (tiCmd.length > 0) return tiCmd;
  }
  return asString(payload.command);
}

export function parseHookInput(rawStdin: string): HookInput {
  let payload: JsonRecord = {};
  const trimmed = rawStdin.trim();
  if (trimmed.length > 0) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const rec = asRecord(parsed);
      if (rec !== null) payload = rec;
    } catch {
      payload = {};
    }
  }
  const vendor = detectVendor(payload);
  const event = asString(payload.hook_event_name);
  const sessionId = asString(payload.session_id) || asString(payload.conversation_id);
  const agentId = asString(payload.agent_id);
  const cwd = asString(payload.cwd);
  const toolName = asString(payload.tool_name);
  const command = extractCommand(payload);

  return {
    rawStdin,
    payload,
    vendor,
    event,
    sessionId,
    agentId,
    cwd,
    toolName,
    command,
  };
}

export function formatContextJson(vendor: Vendor, event: string, text: string): string {
  if (text.length === 0) return "{}";
  if (vendor === "cursor") {
    return JSON.stringify({ additional_context: text });
  }
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: event || "PreToolUse",
      additionalContext: text,
    },
  });
}

export function formatDenyJson(vendor: Vendor, event: string, reason: string): string {
  if (vendor === "cursor" || event === "beforeMCPExecution") {
    return JSON.stringify({
      permission: "deny",
      user_message: reason,
      agent_message: reason,
    });
  }
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });
}

export function mergeContexts(outcomes: HookOutcome[], maxChars: number): string {
  const items: Array<{ priority: number; order: number; text: string }> = [];
  for (let i = 0; i < outcomes.length; i++) {
    const item = outcomes[i]!;
    if (item.kind === "context" && item.context && item.context.trim().length > 0) {
      items.push({
        priority: item.priority !== undefined ? item.priority : 50,
        order: i,
        text: item.context.trim(),
      });
    }
  }
  items.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.order - b.order;
  });

  const kept: string[] = [];
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    const chunk = items[i]!.text;
    const sep = kept.length > 0 ? 2 : 0;
    if (kept.length === 0 || total + sep + chunk.length <= maxChars) {
      kept.push(chunk);
      total += sep + chunk.length;
    }
  }
  return kept.join("\n\n");
}
