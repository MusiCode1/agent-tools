/**
 * codex-store — קריאת סשני Codex ישירות מקובצי ה-rollout.
 *
 * עד 06/09/2026 סשני codex נכנסו לארכיון **דרך cass בלבד**; כשהיא פרשה
 * הקליטה מתה בשקט (נמדד 01/11: אפס סשני codex מאז 01/09 ב-violate9,
 * ואפס אי-פעם ב-mission13 — שם cass ריקה). הסכמה של codex כבר הייתה
 * כתובה בסכמות (היום בריפו agent-session-schemas), אבל איש לא כתב קורא. זה הקורא.
 *
 * מקור: `~/.codex/sessions/<שנה>/<חודש>/<יום>/rollout-<ISO>-<sessionId>.jsonl`
 *        ו־`~/.codex/archived_sessions/` לסשנים שהועברו לארכיון.
 * כל שורה: `{timestamp, ordinal, type, payload}` — ‏`ordinal` דטרמיניסטי.
 *
 * 🔑 המפתח הוא `session_meta.payload.session_id` — המזהה הילידי של codex,
 *    ולא נתיב. אומת 01/11: הוא זהה ל-UUID בשם-הקובץ ול-`acpSessionId`
 *    של drive-coding (3/3). ראו `drive-coding-docs/investigations/
 *    2026-10-01-codex-rollout-and-cli-message-mapping.md`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { JsonlMeta, JsonlMsg } from "./jsonl-meta";

/** מטא של codex: שדות ש-JsonlMeta (שמשותף עם Claude) אינו מכיר. */
export type CodexMeta = JsonlMeta & {
  duration_ms?: number;
  time_to_first_token_ms?: number;
  rate_limits?: unknown;
};

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/** אינדקס sessionId → נתיב. המפתח נגזר משם-הקובץ כדי לא לפתוח 150+ קבצים. */
export function indexCodexSessions(home: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, depth = 0) => {
    if (depth > 4) return;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p, depth + 1);
      else {
        const m = UUID_RE.exec(e);
        if (m) out.set(m[1], p);
      }
    }
  };
  // Codex מעביר סשן שהועבר לארכיון ל-archived_sessions. אם הקובץ קיים בשניהם, sessions גובר.
  for (const name of ["archived_sessions", "sessions"]) {
    const root = join(home, ".codex", name);
    if (existsSync(root)) walk(root);
  }
  return out;
}

/** כותרות שה-CLI כבר גזר: `~/.codex/session_index.jsonl` → id → thread_name. */
export function codexTitles(home: string): Map<string, string> {
  const out = new Map<string, string>();
  const p = join(home, ".codex", "session_index.jsonl");
  if (!existsSync(p)) return out;
  let raw: string;
  try { raw = readFileSync(p, "utf8"); } catch { return out; }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
      if (typeof o.id === "string" && typeof o.thread_name === "string" && o.thread_name)
        out.set(o.id, o.thread_name);
    } catch { /* שורה פגומה — מדלגים, לא מפילים */ }
  }
  return out;
}

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const c of content) {
    if (typeof c === "string") { parts.push(c); continue; }
    const o = c as Record<string, unknown> | null;
    if (o && typeof o.text === "string") parts.push(o.text);
  }
  return parts.join("\n");
};

/** השוואת טקסט בלי רווחים ופיסוק. */
const bare = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * קריאת rollout יחיד. כל `response_item` הופך לרשומה משלו — בשונה מ-Claude,
 * שבו בלוקים יושבים בתוך הודעה אחת. כך נשמרים `ordinal` והחותמת לכל פריט.
 * מוסכמת `text`/`lean`/`heavy` זהה ל-`jsonl-meta.partsText`.
 */
export function readCodexSession(path: string): { meta: CodexMeta; messages: JsonlMsg[] } | null {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return null; }

  type Rec = { timestamp?: string; ordinal?: number; type?: string; payload?: Record<string, unknown> };
  const recs: Rec[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try { recs.push(JSON.parse(line) as Rec); } catch { /* שורה פגומה */ }
  }
  if (!recs.length) return null;

  // סדר דטרמיניסטי לפי ordinal כשקיים; אחרת סדר-הקובץ.
  recs.sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));

  const meta: CodexMeta = {};
  const record_types: Record<string, number> = {};
  const messages: JsonlMsg[] = [];
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, thinking_tokens: 0 };
  let sawUsage = false;

  // בשיחה קולית Codex מעתיק את רוב התמליל להודעות realtime_delegation, ושם הוא כבר נשמר.
  const delegated = recs
    .filter((r) => r.type === "response_item" && r.payload?.type === "message")
    .map((r) => textOf(r.payload!.content))
    .filter((text) => text.includes("<realtime_delegation>"))
    .map(bare).join("\n");

  for (const r of recs) {
    const t = String(r.type ?? "?");
    record_types[t] = (record_types[t] ?? 0) + 1;
    const pl = (r.payload ?? {}) as Record<string, unknown>;

    if (t === "session_meta") {
      if (typeof pl.cwd === "string") meta.cwd = pl.cwd;
      if (typeof pl.cli_version === "string") meta.cli_version = pl.cli_version;
      if (typeof pl.model_provider === "string") meta.primary_model = pl.model_provider;
      meta.started_at = r.timestamp ?? (typeof pl.timestamp === "string" ? pl.timestamp : undefined);
      continue;
    }
    if (t === "turn_context") {
      if (!meta.cwd && typeof pl.cwd === "string") meta.cwd = pl.cwd;
      continue;
    }
    if (t === "token_usage_record") {
      const u = (pl.usage ?? pl) as Record<string, unknown>;
      const num = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
      usage.input_tokens += num("input_tokens");
      usage.output_tokens += num("output_tokens");
      usage.cache_read_input_tokens += num("cached_input_tokens") + num("cache_read_input_tokens");
      usage.thinking_tokens += num("reasoning_output_tokens");
      sawUsage = true;
      continue;
    }
    if (t !== "response_item") {
      // 🔑 רשומות-בקרה נשמרות במלואן ולא נזרקות: הן מחזיקות duration_ms,
      //    time_to_first_token_ms, rate_limits, תזמון פר-פריט ו-mcp_attribution.
      //    הטקסט הוא סמן בלבד — ה-payload המלא יושב ב-heavy, שנדחס ואינו ב-FTS.
      const sub = typeof pl.type === "string" ? pl.type : t;
      if (t === "event_msg" && sub === "task_complete") {
        if (typeof pl.duration_ms === "number") meta.duration_ms = pl.duration_ms;
        if (typeof pl.time_to_first_token_ms === "number") meta.time_to_first_token_ms = pl.time_to_first_token_ms;
      }
      if (t === "event_msg" && sub === "token_count" && pl.rate_limits) meta.rate_limits = pl.rate_limits;
      if (t === "realtime_item" && sub === "transcript_segment" && typeof pl.text === "string") {
        const said = bare(pl.text);
        if (said && !delegated.includes(said)) {
          const extra = { voice: true, realtime_session_id: pl.realtime_session_id };
          messages.push({ role: pl.role === "user" ? "user" : "assistant", content: pl.text, created_at: r.timestamp, extra });
          continue;
        }
      }
      const marker = `[${t}: ${sub}]`;
      messages.push({ role: "control", content: marker, lean: marker, created_at: r.timestamp, heavy: [{ kind: t, sub, payload: pl }] });
      continue;
    }

    const kind = String(pl.type ?? "?");
    const ts = r.timestamp;
    if (kind === "message") {
      const text = textOf(pl.content);
      if (!text) {
        // הודעה של תמונה בלבד. מערך ריק אינו הודעה.
        const kinds = Array.isArray(pl.content) ? pl.content.map((c) => String((c as Record<string, unknown> | null)?.type ?? "?")) : [];
        if (kinds.some((k) => !k.endsWith("_text"))) {
          const marker = kinds.map((k) => `[${k}]`).join("\n");
          messages.push({ role: String(pl.role ?? "assistant"), content: marker, lean: marker, created_at: ts, heavy: [{ kind, payload: pl }], aside: true });
        }
        continue;
      }
      messages.push({ role: String(pl.role ?? "assistant"), content: text, lean: text, created_at: ts });
    } else if (kind === "reasoning") {
      const text = textOf(pl.summary ?? pl.content);
      const marker = `[reasoning: ${text.length}]`;
      messages.push({ role: "assistant", content: marker, lean: marker, created_at: ts, heavy: [{ kind: "reasoning", payload: pl }] });
    } else if (kind === "function_call" || kind === "custom_tool_call") {
      const name = String(pl.name ?? "?");
      const args = JSON.stringify(pl.arguments ?? pl.input ?? "");
      messages.push({
        role: "assistant", content: `[Tool: ${name}] ${args.slice(0, 1500)}`,
        lean: `[Tool: ${name}]`, created_at: ts, heavy: [{ kind, name, payload: pl }],
      });
    } else if (kind === "function_call_output" || kind === "custom_tool_call_output") {
      const body = typeof pl.output === "string" ? pl.output : JSON.stringify(pl.output ?? "");
      messages.push({
        role: "tool", content: body.slice(0, 2000),
        lean: `[tool_result: ${body.length}]`, created_at: ts, heavy: [{ kind, payload: pl }],
      });
    } else if (kind === "agent_message") {
      // הודעה בין סוכנים. כשהתוכן מוצפן נשארת גלויה רק כותרת, ולכן היא לא נכנסת לחיפוש.
      const text = textOf(pl.content) || "[agent_message]";
      const sealed = Array.isArray(pl.content) && pl.content.some((c) => (c as Record<string, unknown> | null)?.type === "encrypted_content");
      messages.push({
        role: sealed ? "control" : "assistant", content: text, lean: text, created_at: ts, aside: true,
        extra: { agent_message: true, author: pl.author, recipient: pl.recipient }, heavy: [{ kind, payload: pl }],
      });
    } else if (kind !== "additional_tools") {   // הגדרות הכלים, זהות כמעט בכל סשן
      // סוג שטרם ראינו נשמר במלואו, במקום להיעלם בשקט.
      const marker = `[response_item: ${kind}]`;
      messages.push({ role: "control", content: marker, lean: marker, created_at: ts, heavy: [{ kind, payload: pl }], aside: true });
    }
  }

  meta.record_types = record_types;
  meta.ended_at = recs[recs.length - 1]?.timestamp;
  if (sawUsage) meta.usage = usage;
  if (!messages.length) return null;
  return { meta, messages };
}
