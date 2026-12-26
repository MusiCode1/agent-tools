import { isAbsolute } from "node:path";
import { die, CliExit, pythonRepr, type SearchArgs } from "./args";
import { SessionsConnectionError, SessionsPermissionError, withConnection, type Row, type SqlParam } from "./sessions-db";
import { failure, type Group, type Hit, type SourceResult } from "./render";
import { asRecord, readJson, STATUS_ID, timestamp, updateObservation, utcStamp } from "./status";
import { clean, clip, fmtTs, ftsQuery, lexicalMatch, partRe, termParts, window, wordFilter, words } from "./text";
import { encodeJson } from "../server/json";

const SCAN_STEPS = [40, 200, 800];
const COUNT_CAP = 10000;
const STATUS_SECONDS = 3600;
const MIXED = ["# AGENTS.md instructions", "<t3_code_instructions>", "<user_info>", "<environment_context>",
  "<system-reminder>", "<system_reminder>", "<INSTRUCTIONS>", "<agent_skills>", "<rules>", "<git_status>"];
const INJECTED = ["<model_switch>", "<skills_instructions>", "<recommended_plugins>", "<permissions", "<collaboration_mode>",
  "<local-command-", "<command-name>", "[tool_result", "[Tool:", "[reasoning:", "[thinking:", "Base directory for this skill",
  "The following is the Codex agent", "<turn_aborted>", "[Previous conversation summary]",
  "This session is being continued", "Context handoff"];
const REQUEST = /<(user_query|user_request)>\s*(.*?)(?:<\/\1>|$)/s;
const WRAPPER = /<(system-reminder|system_reminder|environment_context|t3_code_instructions|user_info|agent_skills|rules|git_status|INSTRUCTIONS)\b[^>]*>.*?<\/\1>/gs;
const SEARCH_FIELDS = "m.session_id, m.role, s.project, s.cli, m.ts, s.title, s.cwd";
const SEARCH_TABLES = "from messages_fts f join messages m on m.rowid=f.rowid join sessions s on s.session_id=m.session_id ";

function conversationText(text: string): string {
  const request = REQUEST.exec(text);
  if (request) return request[2].trim();
  return [...text.matchAll(WRAPPER)][0]?.index === 0 ? text.replace(WRAPPER, "").trim() : "";
}

export function shortSid(sid: string): string {
  const tail = sid.slice(sid.lastIndexOf("/") + 1);
  return /([0-9a-f]{8})(?:[-_][0-9a-f]{4}){0,3}/.exec(tail)?.[1] ?? clip(tail, 12);
}

type Match = Hit & { session: string; role: string; text: string };
type Score = [number, number, number];

function compareScore(a: Score, b: Score): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function sessionGroups(hits: Match[], limit: number, regs: RegExp[], phrase: string, intent: string | null): Group[] {
  const grouped = new Map<string, { index: number; score: Score; count: number }>();
  const roles = intent === "troubleshoot" ? ["assistant", "tool"] : ["user", "assistant"];
  for (const [index, hit] of hits.entries()) {
    const [full, count] = lexicalMatch(regs, phrase, [hit.text]);
    const score: Score = [Number(full), count, Number(roles.includes(hit.role))];
    const group = grouped.get(hit.session);
    if (!group) {
      grouped.set(hit.session, { index, score, count: 1 });
    } else {
      group.count++;
      if (compareScore(score, group.score) > 0) Object.assign(group, { index, score });
    }
  }
  return [...grouped.values()].sort((a, b) => compareScore(b.score, a.score)).slice(0, limit)
    .map(({ index, count }) => ({ session: hits[index].session, matched_messages: count,
      ...(index < limit ? { hit_index: index } : { representative: hits[index] }) }));
}

export async function searchSessions(args: SearchArgs, ctx: number, signal?: AbortSignal): Promise<SourceResult> {
  if (args.status) return sessionStatus(signal);
  const term = args.term ?? "";
  const where: string[] = ["messages_fts match ?"];
  const params: SqlParam[] = [ftsQuery(term)];
  for (const [column, value] of [["m.role", args.role], ["s.cli", args.cli]]) {
    if (!value) continue;
    where.push(column + " = ?");
    params.push(value);
  }
  if (!args.role && !args.include_tools && args.intent !== "troubleshoot") where.push("m.role in ('user', 'assistant')");
  if (args.project) {
    where.push("(s.project like ? or s.cwd like ?)");
    params.push(`%${args.project}%`, `%${args.project}%`);
  }
  if (args.bounds[0] !== null) {
    where.push("m.ts >= ?");
    params.push(args.bounds[0] * 1000);
  }
  for (const prefix of INJECTED) {
    where.push("(m.role = 'tool' or substr(m.text, 1, ?) <> ?)");
    params.push(prefix.length, prefix);
  }
  const mixed = MIXED.map(() => "substr(m.text, 1, ?) = ?").join(" or ");
  const prefixParams = MIXED.flatMap((prefix) => [prefix.length, prefix]);
  const pageParams = [...prefixParams, ...prefixParams, ...params];
  const condition = where.join(" and ");
  const sql = `select ${SEARCH_FIELDS}, (${mixed}) as mixed, case when (${mixed}) then substr(m.text, -8192) ` +
    `else snippet(messages_fts,0,'«','»','…',${Math.min(Math.max(ctx * 5, 10), 64)}) end ${SEARCH_TABLES}` +
    `where ${condition} order by f.rowid desc limit ?`;
  const countSql = `select count(*) from (select 1 ${SEARCH_TABLES}where ${condition} limit ${COUNT_CAP})`;
  try {
    return await withConnection(async (query) => {
      const [count, first] = await query.batch([[countSql, params], [sql, [...pageParams, SCAN_STEPS[0]]]]);
      const total = Number(count.rows[0][0]);
      const ok = args.no_word ? null : wordFilter(term, false);
      const regs = termParts(term).map((part) => partRe(part, !args.no_word)).filter((re): re is RegExp => re !== null);
      const phrase = words(term).join(" ").replace(/^"+|"+$/g, "").replaceAll("״", '"').toLowerCase();
      const any = /\b(?:OR|NOT)\b/.test(term);
      let hits: Match[] = [];
      let scanned = 0;
      for (const [index, cap] of SCAN_STEPS.entries()) {
        const batch = index ? await query(sql, [...pageParams, cap]) : first.rows;
        hits = [];
        scanned = batch.length;
        for (const row of batch) {
          const [sid, role, project, cli, ts, title, cwd, isMixed, text] = row as
            [string, string, string | null, string | null, number | null, string | null, string | null, number, string | null];
          let txt: string;
          if (isMixed) {
            txt = conversationText(text ?? "");
            const matches = regs.map((re) => re.test(txt));
            if (!txt || regs.length && !(any ? matches.some(Boolean) : matches.every(Boolean))) continue;
            txt = window(txt, regs, ctx);
          } else {
            txt = clean(text ?? "");
            if (role !== "tool" && args.role !== role && INJECTED.some((prefix) => txt.startsWith(prefix))) continue;
          }
          if (ok && !ok(txt)) continue;
          hits.push({ session: sid, short: shortSid(sid), role, project, cli, title, cwd, ts, text: clip(words(txt).join(" "), 8000) });
        }
        if (scanned < cap || (args.all_matches ? hits.length : new Set(hits.map((hit) => hit.session)).size) >= args.limit) break;
      }
      const groups = sessionGroups(hits, args.limit, regs, phrase, args.intent);
      return { source: "sessions", total, capped: total >= COUNT_CAP, hits: hits.slice(0, args.limit), groups,
        scanned, shown: Math.min(args.limit, hits.length), scan_capped: scanned >= SCAN_STEPS.at(-1)! && total > scanned,
        truncated: total > scanned || hits.length > args.limit };
    }, signal, true);
  } catch (error) {
    if (error instanceof SessionsPermissionError) return failure("sessions", "PERMISSION_DENIED", "הגישה למקור נדחתה");
    if (error instanceof SessionsConnectionError) return failure("sessions", "DATABASE_UNAVAILABLE", "מסד הסשנים אינו זמין");
    throw error;
  }
}

export function sessionsUpdateStatus(now = Date.now()) {
  const ids = [...new Set((process.env.ASK_SESSIONS_STATUS_SOURCES ?? "").split(",").map((id) => id.trim())
    .filter((id) => STATUS_ID.test(id)))].slice(0, 32);
  const path = process.env.ASK_SESSIONS_STATUS_FILE ?? "";
  const receipt = ids.length && isAbsolute(path) ? asRecord(readJson(path, 32768)) : {};
  const sources = receipt.schema === 1 ? asRecord(receipt.sources) : {};
  return ids.map((id) => {
    const item = Object.hasOwn(sources, id) ? asRecord(sources[id]) : {};
    let checked = utcStamp(item.last_checked_at, now);
    let success = utcStamp(item.last_success_at, now);
    let outcome = typeof item.outcome === "string" ? item.outcome : "unknown";
    if (!checked || !["ok", "error"].includes(outcome) ||
        outcome === "ok" && !success || success && Date.parse(success) > Date.parse(checked)) {
      checked = success = null;
      outcome = "unknown";
    }
    return { id, ...updateObservation(checked, success, outcome, STATUS_SECONDS, now) };
  });
}

export function delayedSessionSources(): string[] {
  return sessionsUpdateStatus().filter((row) => row.update_status === "error" || row.update_status === "delayed")
    .map((row) => row.id);
}

async function sessionStatus(signal?: AbortSignal): Promise<SourceResult> {
  let result: SourceResult = { source: "sessions" };
  try {
    await withConnection((query) => query(
      `select 1 from (select ${SEARCH_FIELDS}, m.text, snippet(messages_fts,0,'','','',10) ${SEARCH_TABLES}` +
      "where messages_fts match ? limit 1)", ["askstatusprobe"]), signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof SessionsPermissionError) return failure("sessions", "PERMISSION_DENIED", "הגישה למקור נדחתה");
    result = failure("sessions", "DATABASE_UNAVAILABLE", "מסד הסשנים אינו זמין");
  }
  const now = Date.now();
  const machines = sessionsUpdateStatus(now);
  return { ...result, machines, search_checked_at: timestamp(now),
    last_sync: Object.fromEntries(machines.map((row) => [row.id, row.last_success_at])), latest_message_ms: null };
}

export async function showSession(fragment: string, json: boolean, signal?: AbortSignal): Promise<string> {
  try {
    return await withConnection(async (query) => {
      const selection = "select session_id, cli, project, cwd, started_at, title from sessions ";
      let rows = await query(selection + "where session_id = ?", [fragment]);
      if (!rows.length) {
        const candidates = await query(selection + "where session_id like ?", [`%${fragment}%`]);
        rows = candidates.filter(([id]) => String(id).split("/").at(-1)?.includes(fragment));
      }
      if (!rows.length) die(`אין סשן התואם ${pythonRepr(fragment)}`);
      if (rows.length > 1 && new Set(rows.map(([id]) => shortSid(String(id)))).size === 1) {
        const counts = await query.batch(rows.map(([id]) => ["select count(*) from messages where session_id = ?", [String(id)]]));
        let best = 0;
        for (let i = 1; i < counts.length; i++) {
          if (Number(counts[i].rows[0][0]) > Number(counts[best].rows[0][0])) best = i;
        }
        rows = [rows[best]];
      }
      if (rows.length > 1) {
        const stderr = [`${rows.length} סשנים תואמים — להרחיב את המזהה:`,
          ...rows.slice(0, 8).map(([id, cli, project, , , title]) =>
            `  ${shortSid(String(id))}  ${project ?? "None"} · ${cli ?? "None"} · ${clip(words(String(title ?? "")).join(" "), 52)}`),
        ].join("\n") + "\n";
        throw new CliExit({ code: 2, stdout: "", stderr });
      }
      const [id, cli, project, cwd, , title] = rows[0];
      const sid = String(id);
      const sql = "select role, model, ts, text from messages where session_id = ? order by seq, rowid";
      const messages: Row[] = [];
      if (query.remote) {
        const pageSize = 200;
        while (true) {
          const page = await query(sql + " limit ? offset ?", [sid, pageSize, messages.length]);
          messages.push(...page);
          if (page.length < pageSize) break;
        }
      } else {
        messages.push(...await query(sql, [sid]));
      }
      if (json) {
        const [{ columns, rows: meta }] = await query.batch([["select * from sessions where session_id = ?", [sid]]]);
        const metadata = Object.fromEntries(columns.map((name, index) => [name, meta[0][index]]));
        return encodeJson({ session: { id: sid, ...metadata },
          messages: messages.map(([role, model, ts, text]) => ({ role, model, ts, text })) }) + "\n";
      }
      const output = ["# " + words(String(title || "(ללא כותרת)")).join(" "),
        `${cli ?? "None"} · ${project ?? "None"} · ${cwd || "?"} · ${messages.length} הודעות`, "─".repeat(60)];
      for (const [role, model, ts, text] of messages) {
        output.push(`\n## ${role}${model ? " (" + model + ")" : ""} · ${fmtTs(ts as number | null)}`, String(text ?? "None"));
      }
      return output.join("\n") + "\n";
    }, signal, true);
  } catch (error) {
    if (error instanceof SessionsConnectionError) die(error.message);
    throw error;
  }
}
