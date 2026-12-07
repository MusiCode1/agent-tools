/**
 * antigravity-store — קריאת שיחות Antigravity מקובצי התמליל.
 *
 * אותו מבנה תיקיות ב־CLI (`agy`) ובספק Antigravity של T3 Code:
 *   <root>/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl
 *   <root>/conversation_summaries.db   כותרת, תיקיית עבודה ושיחת אב
 *
 * `transcript.jsonl` הוא אותו תמליל עם שדות מקוצרים (`truncated_fields`), ו־`chunks/`
 * הוא אותו תמליל חתוך לפי בייטים. `conversations/<id>.db` הוא protobuf ואינו נקרא.
 *
 * הקובץ append-only ואינו ממוין לפי step_index. שומרים על סדר הקובץ, כי seq הוא
 * חלק ממזהה ההודעה במסד: מיון היה מזיז הודעות ישנות ויוצר כפילויות בקריאה הבאה.
 */
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonlMeta, JsonlMsg } from "./jsonl-meta";

export type AntigravityInfo = { title?: string; cwd?: string; parent?: string; agent?: string };
export type AntigravityRef = { id: string; path: string; info: AntigravityInfo };

const list = (dir: string): string[] => {
  try { return readdirSync(dir); } catch { return []; }
};

function roots(home: string): string[] {
  const t3 = join(home, ".t3", "userdata", "providers", "antigravity");
  return [
    join(home, ".gemini", "antigravity-cli"),
    ...list(t3).map((instance) => join(t3, instance, "antigravity-acp")),
  ];
}

function summaries(root: string): Map<string, AntigravityInfo> {
  const out = new Map<string, AntigravityInfo>();
  const path = join(root, "conversation_summaries.db");
  if (!existsSync(path)) return out;
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    db.exec("pragma busy_timeout=3000");
    const rows = db.query(`SELECT conversation_id id, title, workspace_uris uris,
      parent_conversation_id parent, agent_name agent FROM conversation_summaries`).all() as
      Record<"id" | "title" | "uris" | "parent" | "agent", string | null>[];
    for (const r of rows) {
      let cwd: string | undefined;
      try { cwd = fileURLToPath(JSON.parse(r.uris || "[]")[0]); } catch { /* אין תיקיית עבודה */ }
      out.set(r.id!, {
        title: r.title || undefined, cwd, parent: r.parent || undefined, agent: r.agent || undefined,
      });
    }
  } catch { /* המטא הוא תוספת; השיחה נשמרת גם בלעדיו */ }
  finally { db?.close(); }
  return out;
}

/** כל השיחות שיש להן תמליל ושהשתנו מאז `since` (‏ms). */
export function findAntigravity(home: string, since = 0): AntigravityRef[] {
  const out: AntigravityRef[] = [];
  for (const root of roots(home)) {
    const brain = join(root, "brain");
    const ids = list(brain);
    if (!ids.length) continue;
    const info = summaries(root);
    for (const id of ids) {
      const logs = join(brain, id, ".system_generated", "logs");
      const path = ["transcript_full.jsonl", "transcript.jsonl"].map((f) => join(logs, f)).find((p) => existsSync(p));
      if (!path || statSync(path).mtimeMs < since) continue;
      out.push({ id, path, info: info.get(id) ?? {} });
    }
  }
  return out;
}

type Step = {
  step_index?: number; source?: string; type?: string; status?: string; created_at?: string;
  content?: string; thinking?: string; tool_calls?: { name?: string; args?: unknown }[];
  model?: string; input_tokens?: number; output_tokens?: number; cache_read_tokens?: number;
  [k: string]: unknown;
};

const REQUEST = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/;

export function readAntigravity(path: string): { meta: JsonlMeta; messages: JsonlMsg[] } | null {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return null; }

  const messages: JsonlMsg[] = [];
  const record_types: Record<string, number> = {};
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, thinking_tokens: 0, assistant_turns: 0 };
  let model: string | undefined, first: string | undefined, last: string | undefined;

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let s: Step;
    try { s = JSON.parse(line); } catch { continue; } // שורה אחרונה חלקית בשיחה חיה
    const type = String(s.type ?? "?");
    record_types[type] = (record_types[type] ?? 0) + 1;
    const at = s.created_at;
    if (at && (!first || at < first)) first = at;
    if (at && (!last || at > last)) last = at;
    if (s.model) model = s.model;
    usage.input_tokens += s.input_tokens ?? 0;
    usage.output_tokens += s.output_tokens ?? 0;
    usage.cache_read_input_tokens += s.cache_read_tokens ?? 0;

    const text = s.content ?? "";
    // מה שאינו טקסט נשאר גלוי ב-extra; הרשומה המלאה נדחסת ב-heavy.
    const { content, thinking, tool_calls, created_at, media, error, ...extra } = s;
    const base = { created_at: at, model: s.model, extra };

    if (type === "USER_INPUT") {
      const request = REQUEST.exec(text)?.[1] ?? text;
      messages.push({ ...base, role: "user", content: request, heavy: request === text ? undefined : [s] });
    } else if (type === "PLANNER_RESPONSE") {
      usage.assistant_turns++;
      const tools = tool_calls ?? [];
      const named = (args: boolean) => tools.map((t) =>
        `[Tool: ${t.name ?? "?"}]` + (args ? ` ${JSON.stringify(t.args ?? {}).slice(0, 1500)}` : ""));
      const body = text || tools.length ? [] : [`[thinking: ${thinking?.length ?? 0}]`];
      if (text) body.push(text);
      messages.push({
        ...base, role: "assistant", content: [...body, ...named(true)].join("\n"), lean: [...body, ...named(false)].join("\n"),
        heavy: thinking || tools.length ? [s] : undefined,
      });
    } else if (s.source === "SYSTEM") {
      const marker = `[${type}]`;
      messages.push({ ...base, role: "control", content: marker, lean: marker, heavy: [s] });
    } else {
      messages.push({ ...base, role: "tool", content: text.slice(0, 2000), lean: `[tool_result: ${type} ${text.length}]`, heavy: [s] });
    }
  }

  if (!messages.length) return null;
  return { meta: { record_types, primary_model: model, started_at: first, ended_at: last, usage }, messages };
}
