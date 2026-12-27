import { conversationText, INJECTED, REQUEST_PREFIXES } from "../engine/session-text";
import { clip, clipExcerpt, ftsPhrase, partRe, termParts } from "../engine/text";
import { withConnection, type SqlParam } from "../engine/sessions-db";

export { SessionsConnectionError, SessionsPermissionError } from "../engine/sessions-db";
export { clip, partRe as partPattern } from "../engine/text";

const ROW_LIMIT = 400;
const SNIPPET_BEFORE = 120;
const SNIPPET_LENGTH = 320;
const MESSAGE_LIMIT = 30_000;
const TAIL_LIMIT = 8000;
const PAGE = 200;

const MIXED = REQUEST_PREFIXES.map(() => "substr(m.text, 1, ?) = ?").join(" or ");
const STARTS = REQUEST_PREFIXES.flatMap(prefix => [prefix.length, prefix]);
export const HIDDEN_TITLES = ["Guardian review"];

function readable(raw: string | null, mixed = false): string {
  const value = raw ?? "";
  const text = conversationText(value, mixed || REQUEST_PREFIXES.some(prefix => value.startsWith(prefix)));
  if (INJECTED.some(prefix => text.startsWith(prefix)) || text.startsWith('{"') && text.endsWith("}")) return "";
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

    // Exclude instruction headers without requests in SQL. Mixed rows must be
    // decoded before clipping, or the snippet can lose the opening delimiter.
    where.push(`(not (${MIXED}) or instr(m.text, '<user_request>') or instr(m.text, '<user_query>'))`);
    params.push(...STARTS);
    const markup = "m.text glob '*<[a-zA-Z_]*'";
    const place = "coalesce(nullif(instr(lower(m.text), lower(?)), 0), instr(lower(m.text), lower(?)))";
    const rows = await withConnection((query) => query(
      `select m.session_id, m.role, m.ts, s.project, s.cli, s.title,
        ${MIXED} as mixed, ${markup} as markup,
        case when ${MIXED} then substr(m.text, -${TAIL_LIMIT})
             when ${markup} then substr(m.text, 1, ${MESSAGE_LIMIT + 1})
             else substr(m.text, max(1, ${place} - ${SNIPPET_BEFORE}), ${SNIPPET_LENGTH}) end
        from messages_fts f join messages m on m.rowid = f.rowid
        join sessions s on s.session_id = m.session_id
        where ${where.join(" and ")} order by f.rowid desc limit ${ROW_LIMIT}`,
      [...STARTS, ...STARTS, phrase, needle, ...params],
    ));
    const groups = new Map<string, { hit: SessionHit; strength: number; user: boolean }>();
    const seen = new Map<string, string>();
    const required = phrases.map(phrase => partRe(phrase.split(" "), false)).filter(pattern => pattern !== null);
    for (const [id, role, ts, project, cli, title, mixed, markup, raw] of rows as
         [string, string, number | null, string | null, string | null, string | null, number, number, string | null][]) {
      let excerpt = raw ?? "";
      if (mixed || markup) {
        const visible = readable(raw, Boolean(mixed));
        const match = required[0]?.exec(visible);
        if (!match || !required.every(pattern => pattern.test(visible))) continue;
        const start = Array.from(visible.slice(0, match.index)).length;
        excerpt = clipExcerpt(visible, SNIPPET_LENGTH, [start, start + Array.from(match[0]).length]);
      }
      const text = excerpt.replace(/<\/?[a-zA-Z_][\w-]*>/g, " ").trim().replace(/\s+/g, " ");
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
      const sql = `select role, ts, ${MIXED} as mixed, case when ${MIXED} then substr(text, -${TAIL_LIMIT})
        else substr(text, 1, ${MESSAGE_LIMIT + 1}) end
        from messages m where session_id = ? and role in ('user', 'assistant')
        ${INJECTED.map(() => "and substr(text, 1, ?) <> ?").join(" ")}
        order by seq, rowid limit ? offset ?`;
      const filters = INJECTED.flatMap((prefix) => [prefix.length, prefix]);
      const messages: Array<{ role: string; ts: number; text: string; cut: boolean }> = [];
      for (let offset = 0;; offset += PAGE) {
        const page = await query(sql, [...STARTS, ...STARTS, id, ...filters, PAGE, offset]);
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
