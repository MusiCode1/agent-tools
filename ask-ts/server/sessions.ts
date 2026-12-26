import { clip, ftsPhrase, partRe, termParts } from "../engine/text";
import { withConnection, type SqlParam } from "../engine/sessions-db";

export { SessionsConnectionError, SessionsPermissionError } from "../engine/sessions-db";
export { clip, partRe as partPattern } from "../engine/text";

const ROW_LIMIT = 400;
const SNIPPET_BEFORE = 120;
const SNIPPET_LENGTH = 320;
const MESSAGE_LIMIT = 30_000;
const TAIL_LIMIT = 8000;
const PAGE = 200;

const INJECTED = [
  "# AGENTS.md instructions", "<user_info>", "<environment_context>", "<t3_code_instructions>",
  "<model_switch>", "<skills_instructions>", "<recommended_plugins>", "<permissions",
  "<collaboration_mode>", "<local-command-", "<INSTRUCTIONS>", "<command-name>",
  "[tool_result", "[Tool:", "[reasoning:", "[thinking:", "Base directory for this skill",
  "The following is the Codex agent", "<turn_aborted>",
  "[Previous conversation summary]", "This session is being continued", "Context handoff",
];
const MIXED = ["<t3_code_instructions>", "<user_info>", "<environment_context>", "# AGENTS.md instructions"];
const WRAPPERS = ["system-reminder", "system_reminder", "environment_context", "t3_code_instructions",
  "user_info", "timestamp", "agent_skills", "rules", "git_status", "open_and_recently_viewed_files", "INSTRUCTIONS"];
const WRAPPED = new RegExp(WRAPPERS.map((tag) => `<${tag}\\b[^>]*>.*?</${tag}>`).join("|"), "gs");
const REQUEST = /<(user_query|user_request)>(.*?)(?:<\/\1>|$)/s;
export const HIDDEN_TITLES = ["Guardian review"];

function readable(raw: string | null, mixed = false): string {
  let text = raw ?? "";
  const request = REQUEST.exec(text);
  if (request) text = request[2];
  else if (mixed || MIXED.some((prefix) => text.startsWith(prefix))) return "";
  text = text.replace(WRAPPED, "").trim();
  if (INJECTED.some((prefix) => text.startsWith(prefix)) || text.startsWith('{"') && text.endsWith("}")) return "";
  return text;
}

export function titleOf(raw: string | null): string {
  const first = readable(raw).split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  if (first.startsWith("<") || first.startsWith("You are Codex") || first === "New Agent" || first === "ok") return "";
  return clip(first, 120);
}

interface SessionHit {
  id: string;
  title: string;
  project: string;
  cli: string;
  ts: number;
  text: string;
}

export class Sessions {
  async search(term: string, since: string, limit: number): Promise<SessionHit[]> {
    const parts = termParts(term);
    const words = parts.map((part) => partRe(part)).filter((part): part is RegExp => part !== null);
    const phrases = parts.map((part) => part.map((word) => word.replace(/^\*+|\*+$/g, "")).join(" "))
      .filter((part) => Array.from(part).length >= 3);
    if (!words.length || !phrases.length) return [];
    const longest = parts.reduce((best, part) => part.join(" ").length > best.join(" ").length ? part : best, []);
    const needle = longest.join(" ").replace(/״/g, '"').replace(/^\*+|\*+$/g, "");
    const phrase = parts.flat().join(" ").replace(/״/g, '"');
    const where = ["messages_fts match ?", "m.role in ('user', 'assistant')",
      `coalesce(s.title, '') not in (${HIDDEN_TITLES.map(() => "?").join(",")})`];
    const params: SqlParam[] = [phrases.map(ftsPhrase).join(" AND "), ...HIDDEN_TITLES];
    for (const prefix of INJECTED) {
      where.push("substr(m.text, 1, ?) <> ?");
      params.push(prefix.length, prefix);
    }
    if (since) {
      const [year, month, day] = since.split("-").map(Number);
      const local = new Date(0);
      local.setFullYear(year, month - 1, day);
      local.setHours(0, 0, 0, 0);
      if (year < 1 || local.getMonth() !== month - 1 || local.getDate() !== day) throw new Error("invalid date");
      where.push("m.ts >= ?");
      params.push(local.getTime());
    }

    const place = "coalesce(nullif(instr(lower(m.text), lower(?)), 0), instr(lower(m.text), lower(?)))";
    const rows = await withConnection((query) => query(
      `select m.session_id, m.role, m.ts, s.project, s.cli, s.title,
        substr(m.text, max(1, ${place} - ${SNIPPET_BEFORE}), ${SNIPPET_LENGTH})
        from messages_fts f join messages m on m.rowid = f.rowid
        join sessions s on s.session_id = m.session_id
        where ${where.join(" and ")} order by f.rowid desc limit ${ROW_LIMIT}`,
      [phrase, needle, ...params],
    ));
    const groups = new Map<string, { hit: SessionHit; strength: number; user: boolean }>();
    const seen = new Map<string, string>();
    for (const [id, role, ts, project, cli, title, raw] of rows as
         [string, string, number | null, string | null, string | null, string | null, string | null][]) {
      const text = (raw ?? "").replace(/<\/?[a-zA-Z_][\w-]*>/g, " ").trim().replace(/\s+/g, " ");
      if (!words.some((word) => word.test(text)) || (seen.has(text) && seen.get(text) !== id)) continue;
      seen.set(text, id);
      const strength = text.toLowerCase().includes(phrase.toLowerCase()) ? 2 : words.every((word) => word.test(text)) ? 1 : 0;
      const user = role === "user";
      const existing = groups.get(id);
      if (!existing) {
        groups.set(id, { strength, user,
          hit: { id, title: titleOf(title), project: project ?? "", cli: cli ?? "", ts: ts ?? 0, text } });
      } else {
        if (strength > existing.strength || strength === existing.strength && user && !existing.user) {
          existing.strength = strength;
          existing.user = user;
          existing.hit.text = text;
        }
        existing.hit.ts = Math.max(existing.hit.ts, ts ?? 0);
      }
    }
    return [...groups.values()].sort((a, b) => b.strength - a.strength || b.hit.ts - a.hit.ts)
      .slice(0, limit).map(({ hit }) => hit);
  }

  async read(id: string) {
    return withConnection(async (query) => {
      const [head] = await query("select title, project, cli, started_at from sessions where session_id = ?", [id]);
      if (!head) return null;
      const [title, project, cli, started] = head;
      const skip = INJECTED.filter((prefix) => !MIXED.includes(prefix));
      const mixed = MIXED.map(() => "substr(text, 1, ?) = ?").join(" or ");
      const sql = `select role, ts, ${mixed} as mixed, case when ${mixed} then substr(text, -${TAIL_LIMIT})
        else substr(text, 1, ${MESSAGE_LIMIT + 1}) end
        from messages where session_id = ? and role in ('user', 'assistant')
        ${skip.map(() => "and substr(text, 1, ?) <> ?").join(" ")}
        order by seq, rowid limit ? offset ?`;
      const starts = MIXED.flatMap((prefix) => [prefix.length, prefix]);
      const filters = skip.flatMap((prefix) => [prefix.length, prefix]);
      const messages: Array<{ role: string; ts: number; text: string; cut: boolean }> = [];
      for (let offset = 0;; offset += PAGE) {
        const page = await query(sql, [...starts, ...starts, id, ...filters, PAGE, offset]);
        for (const [role, ts, mixed, raw] of page as [string, number | null, number, string | null][]) {
          const text = readable(raw, Boolean(mixed));
          const clipped = clip(text, MESSAGE_LIMIT);
          const last = messages.at(-1);
          if (!text || last?.role === role && last.text === clipped) continue;
          messages.push({ role, ts: ts ?? 0, text: clipped, cut: text.length > clipped.length });
        }
        if (page.length < PAGE) break;
      }
      return { id, title: titleOf(title as string | null), project: project ?? "", cli: cli ?? "",
               ts: started ?? 0, messages };
    });
  }
}
