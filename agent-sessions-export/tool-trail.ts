import type { Client, InStatement } from "@libsql/client";
import { redact, redactJsonText } from "./redact";
import { REMOTE_TIMESTAMP } from "./write-batch";

export const TOOL_TRAIL_COLUMNS = ["id", "session_id", "seq", "ts", "tool", "summary"];
export const RETENTION_MS = 30 * 86_400_000;

export type ToolInput = { tool: string; summary: string };
type Data = Record<string, unknown>;

function object(value: unknown): Data | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Data : undefined;
}

export function toolTrailStart(): number | undefined {
  if (process.env.SESSIONS_TOOL_TRAIL !== "1") return undefined;
  const since = Number(process.env.SESSIONS_TOOL_TRAIL_SINCE);
  if (!Number.isSafeInteger(since) || since <= 0) {
    throw new Error("SESSIONS_TOOL_TRAIL_SINCE must be the rollout time in milliseconds");
  }
  return since;
}

const INPUT_FIELDS = ["command", "cmd", "file_path", "path", "pattern", "url"];
const MEDIA_FIELDS = /^(?:image|images|image_url|input_image|media|base64|data_uri|screenshot|file_data|attachments?)$/i;
const MEDIA_TEXT = /data:[^\s,]*;base64,|[A-Za-z0-9+/=_-]{256,}/;

function projectedInput(value: unknown, depth = 0): unknown {
  if (depth > 20) return "[omitted]";
  if (typeof value === "string") return MEDIA_TEXT.test(value) ? "[omitted]" : value;
  if (Array.isArray(value)) return value.map(member => projectedInput(member, depth + 1));
  const fields = object(value);
  if (!fields) return value;
  return Object.fromEntries(Object.entries(fields)
    .filter(([key]) => !MEDIA_FIELDS.test(key))
    .map(([key, member]) => [key, projectedInput(member, depth + 1)]));
}

function short(value: string, limit: number): string {
  return [...value].slice(0, limit).join("");
}

function describe(name: unknown, raw: unknown): ToolInput | undefined {
  if (typeof name !== "string" || !name.trim()) return undefined;
  let input = raw;
  if (typeof raw === "string") {
    try { input = JSON.parse(raw); } catch { /* custom tools can receive plain text */ }
  }
  const fields = object(input);
  const preferred = fields && INPUT_FIELDS.find(key => typeof fields[key] === "string" && fields[key]);
  const projection = projectedInput(preferred ? fields![preferred] : input);
  const serialized = typeof projection === "string" ? redact(projection)
    : redactJsonText(JSON.stringify(projection ?? {})) ?? "";
  return { tool: short(redact(name).trim(), 100), summary: short(serialized.replace(/\s+/g, " ").trim(), 200) };
}

export function toolInputs(message: { role: string; created_at?: string | null; heavy?: unknown[] },
                           oldest: number | undefined): ToolInput[] | undefined {
  if (oldest === undefined || message.role !== "assistant" || !message.created_at
      || !(Date.parse(message.created_at) >= oldest)) return undefined;
  const inputs: ToolInput[] = [];
  const append = (name: unknown, raw: unknown) => {
    const input = describe(name, raw);
    if (input) inputs.push(input);
  };
  for (const raw of message.heavy ?? []) {
    const event = object(raw);
    if (event?.kind === "tool_use") append(event.name, event.input);
    else if (event?.kind === "function_call" || event?.kind === "custom_tool_call") {
      const payload = object(event.payload);
      append(event.name, payload?.arguments ?? payload?.input);
    } else if (event?.type === "PLANNER_RESPONSE" && Array.isArray(event.tool_calls)) {
      for (const call of event.tool_calls) {
        const tool = object(call);
        append(tool?.name, tool?.args);
      }
    }
  }
  return inputs.length ? inputs : undefined;
}

export async function ensureToolTrail(db: Client, staged: boolean): Promise<void> {
  const stageColumn = staged ? ", stage_updated_at INTEGER NOT NULL" : "";
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS tool_trail (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
      ts INTEGER, tool TEXT NOT NULL, summary TEXT NOT NULL${stageColumn}
    );
    CREATE INDEX IF NOT EXISTS idx_tool_trail_session ON tool_trail(session_id);
    CREATE INDEX IF NOT EXISTS idx_tool_trail_ts ON tool_trail(ts);
    ${staged ? "CREATE INDEX IF NOT EXISTS idx_tool_trail_stage ON tool_trail(stage_updated_at);" : ""}
  `);
}

export async function pruneToolTrail(db: Client, now = Date.now()): Promise<number> {
  const cutoff = now - RETENTION_MS;
  const { rowsAffected } = await db.execute({
    sql: `DELETE FROM tool_trail
          WHERE ts < ? OR (ts IS NULL AND coalesce((
            SELECT coalesce(ended_at, started_at) FROM sessions WHERE session_id=tool_trail.session_id
          ), 0) < ?)`,
    args: [cutoff, cutoff],
  });
  return rowsAffected;
}

export function insertToolTrail(id: string, session: string, seq: number, ts: number, input: ToolInput,
                                staged = false): InStatement {
  const stageColumn = staged ? ", stage_updated_at" : "";
  const stageValue = staged ? ", " + REMOTE_TIMESTAMP : "";
  return {
    sql: `INSERT OR IGNORE INTO tool_trail (${TOOL_TRAIL_COLUMNS.join(",")}${stageColumn})
          VALUES (?, ?, ?, ?, ?, ?${stageValue})`,
    args: [id, session, seq, ts, input.tool, input.summary],
  };
}
