import { basename } from "node:path";
import type { Source } from "../server/config";
import { parserError, type SearchArgs } from "./args";
import { byteExcerpt, clip, clipExcerpt, fmtDt, fmtTs, shellQuote, words } from "./text";

export interface Download {
  account: string;
  chat_jid: string;
  message_id: string;
  store?: string;
}

export interface Snippet {
  text: string;
  line?: number | null;
  provenance?: string;
  match?: [number, number];
}

export interface Hit {
  [key: string]: unknown;
  title?: string | null;
  kbtitle?: string;
  kbdescription?: string;
  rbdesc?: string;
  group?: string;
  kind?: string;
  lifecycle?: string;
  effective_lifecycle?: string;
  space?: string;
  audience?: string;
  decision_status?: string;
  decided_on?: string;
  verified_on?: string;
  dupes?: number;
  path?: string;
  snippets?: Snippet[];
  match_provenance?: {
    mode?: string;
    matches?: { form: string; term: string; kind?: string; locations: string[] }[];
    unconfirmed_terms?: string[];
  };
  enrichment?: {
    description?: string;
    keywords?: string[];
    matched_keywords?: string[];
    matches?: { field: string; value: string; terms: string[] }[];
  };
  source_anchor?: { start_line: number; end_line: number };
  document_proof?: { revision: string };
  ref?: string;
  from_me?: boolean;
  ts?: number | null;
  sender?: string;
  channel?: string;
  conv?: string;
  download?: Download;
  text?: string;
  session?: string;
  project?: string | null;
  cli?: string | null;
  role?: string;
}

export interface Observation {
  update_status: string;
  last_outcome: string | null;
  last_checked_at: string | null;
  last_success_at: string | null;
  check_age_seconds: number | null;
  success_age_seconds: number | null;
  warning_after_seconds: number;
}
interface Machine extends Observation { id: string }
interface Repo extends Machine {
  last_indexed_at?: string | null;
  last_synced_at?: string | null;
  indexed_revision?: string | null;
  synced_revision?: string | null;
}
export interface Group {
  session?: string;
  hit_index?: number;
  representative?: Hit;
  matched_messages?: number;
  group?: string;
  shown?: number;
}
export interface SourceResult {
  [key: string]: unknown;
  source: Source;
  hits?: Hit[];
  groups?: Group[];
  total?: number;
  capped?: boolean;
  total_is_estimate?: boolean;
  scanned?: number;
  shown?: number;
  scan_capped?: boolean;
  truncated?: boolean;
  unfiltered?: string[];
  fallback?: boolean | string;
  status?: "ok" | "error";
  error?: string;
  error_code?: string;
  search_status?: string;
  search_checked_at?: string;
  machines?: Machine[];
  repositories?: Repo[];
  index_update?: Observation;
  last_sync?: Record<string, string | null>;
  language?: { status: string; scan_capped?: boolean; additions?: { term: string; alternatives: string[] }[] };
}
export type WarningDetail = { source: Source; code: string; message: string; filters?: string[]; machines?: string[] };
export type SearchStatus = "ok" | "partial" | "error";

export function failure(source: Source, code: string, error: string): SourceResult {
  return { source, status: "error", total: 0, hits: [], error_code: code, error };
}

export const KNOWLEDGE_GROUPS = ["runbooks", "knowledge", "documents", "code", "unclassified", "history"];
const explanationLabels = { description: "תיאור", match: "קטע התאמה", index_preview: "תצוגה מהאינדקס" };
const locationLabels: Record<string, string> = {
  source_text: "גוף המקור", tags: "תגיות מקור", metadata: "מטא־נתוני מקור", path: "נתיב", index_preview: "תצוגה מהאינדקס",
};
const updateLabels: Record<string, string> = {
  ok: "עדכני", delayed: "עיכוב בעדכון", error: "כשל בעדכון", unknown: "לא ידוע", pending: "ממתין לאינדוקס",
};
const searchLabels: Record<string, string> = { ok: "זמין", error: "נכשל", denied: "גישה נדחתה", unknown: "לא ידוע" };
const sourceLabels: Record<Source, string> = { knowledge: "ידע", sessions: "שיחות עם סוכנים", diary: "יומן", comms: "הודעות" };

export function knowledgeExplanation(hit: Hit, intent: string | null) {
  const normalized = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const title = normalized(hit.kbtitle || hit.title || basename(hit.path ?? ""));
  const snippets = hit.snippets ?? [];
  const descriptions = [hit.kbdescription, hit.rbdesc];
  const matches = snippets.filter((snippet) => snippet.provenance !== "index_preview");
  const choices: Array<[keyof typeof explanationLabels, Array<Snippet | string | undefined>]> =
    [["description", descriptions], ["match", matches]];
  if (intent && ["facts", "troubleshoot", "code", "decisions"].includes(intent)) choices.reverse();
  choices.push(["index_preview", snippets.filter((snippet) => snippet.provenance === "index_preview")]);
  for (const [kind, texts] of choices) {
    for (const value of texts) {
      const text = typeof value === "string" ? value : value?.text;
      if (!text) continue;
      const meaning = normalized(text);
      if (meaning && meaning !== title) {
        return { kind, text: clipExcerpt(words(text).join(" "), 180, typeof value === "string" ? undefined : value?.match) };
      }
    }
  }
}

function* knowledgeResultNotes(hit: Hit, compact: boolean) {
  const provenance = hit.match_provenance;
  const mode = provenance?.mode;
  if (mode === "partial") yield "התאמה חלקית";
  if (mode === "enrichment") yield "התאמה בעזרת העשרה אוטומטית";
  if (mode === "expanded" || mode === "language") yield "התאמה בחיפוש מורחב";
  const evidence = provenance?.matches ?? [];
  if (evidence.length && compact) {
    yield "מונחים שנמצאו · " + [...new Set(evidence.map((match) => match.form))].join(" / ");
  } else {
    for (const match of evidence) {
      const forms = match.form === match.term ? match.form : `${match.term} → ${match.form}`;
      const kind = match.kind === "alias" ? "כינוי" : match.kind === "indexed_variant" ? "חלופת כתיב" : "";
      const locations = match.locations.map((location) => locationLabels[location]).filter(Boolean).join(" / ");
      yield [forms, kind, locations].filter(Boolean).join(" · ");
    }
  }
  if (!compact && provenance?.unconfirmed_terms?.length) {
    yield "מונחים ללא התאמה מזוהה · " + provenance.unconfirmed_terms.join(" / ");
  }
  const enrichment = hit.enrichment;
  if (enrichment?.description) {
    yield "תיאור מהעשרה אוטומטית · " + clipExcerpt(words(enrichment.description).join(" "), 180);
  }
  if (enrichment?.matched_keywords?.length) {
    yield "מילות מפתח מהעשרה אוטומטית · " + enrichment.matched_keywords.join(" / ");
  }
  for (const match of enrichment?.matches ?? []) {
    if (match.field !== "keywords_he" && match.field !== "keywords_en") {
      yield `מונח מהעשרה אוטומטית · ${match.value} · ${match.terms.join(" / ")}`;
    }
  }
  const anchor = hit.source_anchor;
  if (anchor) {
    yield `עוגן במקור המאונדקס · שורות ${anchor.start_line}–${anchor.end_line} · ${hit.document_proof?.revision}`;
  } else {
    yield "אין עוגן מאומת במקור";
  }
}

function visibleHits(result: SourceResult, allMatches: boolean): Hit[] {
  const hits = result.hits ?? [];
  if (result.source === "sessions" && !allMatches) {
    return (result.groups ?? []).map((group) => group.representative ?? hits[group.hit_index!]);
  }
  return hits;
}

function* compactExtras(results: SourceResult[], args: SearchArgs, ctx: number) {
  for (const result of results) {
    if (result.error) continue;
    for (const row of visibleHits(result, args.all_matches)) {
      let prefix = "     ";
      let text: string;
      let anchor: string | undefined;
      if (result.source === "knowledge") {
        const explanation = knowledgeExplanation(row, args.intent);
        const notes = [...knowledgeResultNotes(row, true)].join(" · ");
        text = notes;
        if (explanation) {
          prefix += explanationLabels[explanation.kind] + ": ";
          text = explanation.text + " · " + notes;
          if (explanation.kind === "match") {
            const snippet = row.snippets?.find((item) => item.match);
            if (snippet?.match) anchor = Array.from(snippet.text).slice(...snippet.match).join("");
          }
        }
      } else if (result.source === "sessions" || result.source === "comms") {
        text = clip(row.text ?? "", result.source === "sessions" ? Math.max(240, ctx * 18) : 240);
      } else {
        text = clip(row.snippets?.[0]?.text ?? "", Math.max(170, ctx * 18));
      }
      if (text) yield { row, prefix, text, anchor };
    }
  }
}

function observation(row: Observation): string {
  function stamp(value: string | null, age: number | null): string {
    if (!value) return "לא ידוע";
    const minutes = Math.floor((age ?? 0) / 60);
    return value + (minutes ? ` (לפני ${minutes} דקות)` : " (לפני פחות מדקה)");
  }
  const outcome = row.last_outcome === "error" ? " · הבדיקה האחרונה נכשלה" : "";
  return `${updateLabels[row.update_status]} · בדיקה אחרונה ${stamp(row.last_checked_at, row.check_age_seconds)}` +
    `${outcome} · הצלחה אחרונה ${stamp(row.last_success_at, row.success_age_seconds)}` +
    ` · סף אזהרה ${Math.floor(row.warning_after_seconds / 60)} דקות`;
}

export function mediaDownloadLine(download: Download, indent: string): string {
  const source = download.store !== undefined ? ["--store", download.store] : ["--account", download.account];
  const command = ["wacli", "--read-only", ...source, "media", "download", "--chat", download.chat_jid, "--id", download.message_id];
  return indent + command.map(shellQuote).join(" ") + " --output '<path>' --json";
}

function renderHit(result: SourceResult, hit: Hit, ctx: number, compact: Map<Hit, string> | null, lines: string[]) {
  const extra = compact?.get(hit);
  if (result.source === "comms") {
    const who = hit.from_me ? "אני" : hit.sender;
    const head = [fmtDt(hit.ts ?? null), hit.channel, hit.conv, who !== hit.conv ? who : ""].filter(Boolean).join(" · ");
    lines.push(`  ${head}    ask msg ${hit.ref}`);
    if (compact === null) lines.push("     " + clip(hit.text ?? "", 240));
    else if (extra) lines.push(extra);
    if (hit.download) lines.push(mediaDownloadLine(hit.download, "     "));
    return;
  }
  if (result.source === "sessions") {
    const id = hit.session ?? "";
    const reference = (id.startsWith("-") ? "-- " : "") + shellQuote(id);
    lines.push(`  ${fmtTs(hit.ts ?? null)} · ${hit.project ?? "None"} · ${hit.cli ?? "None"} · ${hit.role}    ask session ${reference}`);
    if (compact === null) lines.push("     " + clip(hit.text ?? "", Math.max(240, ctx * 18)));
    else if (extra) lines.push(extra);
    return;
  }
  let group = hit.group;
  let kind = group === "runbooks" && hit.kind === "runbook" ? null : hit.kind;
  let lifecycle = hit.effective_lifecycle ?? hit.lifecycle;
  if (compact && result.source === "knowledge") {
    kind = hit.kind || group || "סוג לא ידוע";
    group = undefined;
    lifecycle ||= "תוקף לא ידוע";
  }
  const tags = [group, kind, hit.space, lifecycle, hit.audience, hit.decision_status, hit.decided_on || hit.verified_on]
    .filter(Boolean).join(" · ");
  const path = hit.path ?? "";
  const title = hit.kbtitle || hit.title;
  const dup = hit.dupes ? `  (+${hit.dupes} עותקים)` : "";
  lines.push(`  ${title && title !== basename(path) ? title + " · " : ""}${path}${tags ? "   [" + tags + "]" : ""}${dup}`);
  if (compact) {
    if (extra) lines.push(extra);
    return;
  }
  if (result.source === "knowledge") {
    for (const note of knowledgeResultNotes(hit, false)) lines.push("     " + note);
  }
  const description = hit.kbdescription || (hit.rbdesc !== title ? hit.rbdesc : null);
  if (description) lines.push("     " + clip(description, Math.max(240, ctx * 18)));
  const snippets = (hit.snippets ?? []).slice(0, result.source === "knowledge" && ctx <= 12 ? 1 : undefined);
  for (const snippet of snippets) {
    const line = snippet.line && snippet.line > 0 ? "L" + snippet.line : "";
    const preview = snippet.provenance === "index_preview" ? explanationLabels.index_preview + " · " : "";
    lines.push(`     ${line.padEnd(6)}${preview}${clipExcerpt(snippet.text, Math.max(170, ctx * 18), snippet.match)}`);
  }
}

export function render(args: SearchArgs, results: SourceResult[], used: Source[], ctx: number, warnings: string[],
  details: WarningDetail[], status: SearchStatus, truncated = false, compact: Map<Hit, string> | null = null): string {
  if (args.json) {
    return JSON.stringify({ term: args.term, status, sources: used, context: ctx, results, warnings,
      ...(details.length ? { warning_details: details } : {}), ...(truncated ? { output_truncated: true } : {}) }) + "\n";
  }
  const lines: string[] = [];
  if (args.status) {
    for (const row of results) {
      lines.push(`${sourceLabels[row.source]} · חיפוש ${searchLabels[row.search_status ?? "unknown"]} · נבדק ב־${row.search_checked_at}`);
      if (row.search_status === "denied") continue;
      if (row.source === "sessions") {
        lines.push("  עדכון לפי שלבי מחזור התחזוקה. גם מחזור ללא הודעות חדשות נחשב להצלחה.");
        for (const machine of row.machines ?? []) lines.push(`  ${machine.id} · ${observation(machine)}`);
        if (!row.machines?.length && !truncated) lines.push("  עדכון השיחות לא ידוע");
      }
      if (row.source === "knowledge" && row.index_update) {
        lines.push("  אימות האינדקס · " + observation(row.index_update));
        const unknown = "לא ידוע";
        for (const repo of row.repositories ?? []) {
          lines.push(`  ${repo.id} · ${observation(repo)} · אינדוקס ${repo.last_indexed_at || unknown}` +
            ` · שינוי עותק מקומי ${repo.last_synced_at || unknown} · גרסה מאונדקסת ${repo.indexed_revision || unknown}` +
            ` · גרסה מסונכרנת ${repo.synced_revision || unknown}`);
        }
      }
    }
    for (const warning of warnings) lines.push("⚠️  " + warning);
    if (truncated) lines.push("⚠️  הפלט קוצר בהתאם לתקציב הבתים");
    return lines.join("\n") + "\n";
  }
  const counts = results.map((r) => r.error ? `${r.source} unavailable` :
    `${r.source} ${r.total_is_estimate ? "≈" : ""}${(r.total ?? 0).toLocaleString("en-US")}${r.capped ? "+" : ""}`).join(" · ");
  const marks = used.map((source) => (source === "comms" || source === "diary" ? "🔒 " : "") + source).join(" · ");
  lines.push(`${args.term ?? "None"} · ${counts}    [מקורות: ${marks} · ctx=${ctx}]`);
  for (const warning of warnings) lines.push("⚠️  " + warning);
  if (truncated) lines.push(compact ? "⚠️  חלק מפרטי הפתיחה לא נכנסו בתקציב הבתים" : "⚠️  הפלט קוצר בהתאם לתקציב הבתים");
  for (const result of results) {
    if (result.error) continue;
    if (result.language?.status === "partial") {
      lines.push("  חיפוש מורחב חלקי. מוצגות התאמות השאילתה המקורית.");
    } else if (result.language?.status === "expanded") {
      const forms = result.language.additions?.map((row) => row.term + " → " + row.alternatives.join(" / ")).join(", ");
      lines.push("  בוצע חיפוש מורחב" + (forms ? " · " + forms : "") + " · לחיפוש בשאילתה המקורית בלבד השתמשו ב־--original");
      if (result.language.scan_capped) lines.push("  מגבלת הסריקה לחיפוש המורחב הושגה.");
    }
    const hits = visibleHits(result, args.all_matches);
    const scanned = result.scanned ?? 0;
    if (!hits.length) {
      lines.push(`\n— ${result.source}: ${result.truncated ? "לא הוצגו תוצאות" : "אין תוצאות"}` + (scanned ? ` (נסרקו ${scanned})` : ""));
      continue;
    }
    const notice = result.truncated ? `  נסרקו ${scanned} · מוצגות ${hits.length} · ` +
      (result.scan_capped ? "מגבלת הסריקה הושגה" : "התוצאות קוצרו") : "";
    lines.push(`\n── ${result.source} ──${notice}`);
    if (result.unfiltered?.length) lines.push("  מסננים שאינם חלים כאן " + result.unfiltered.join(", "));
    if (result.fallback) lines.push("  לא נמצא נוהל לסוכנים בין המועמדים שנסרקו. מוצגים מדריכים או דפי ישות.");
    for (const hit of hits) renderHit(result, hit, ctx, compact, lines);
  }
  return lines.join("\n") + "\n";
}

export function renderWithBudget(args: SearchArgs, input: SourceResult[], used: Source[], ctx: number, warnings: string[],
  details: WarningDetail[], status: SearchStatus, truncated = false): string {
  const results = structuredClone(input);
  const compact = args.compact && !args.json ? new Map<Hit, string>() : null;
  const payload = (cut: boolean) => render(args, results, used, ctx, warnings, details, status, cut, compact);
  let value = payload(truncated);
  const budget = args.max_output;
  if (Buffer.byteLength(value) <= budget) {
    if (!compact) return value;
    let remaining = budget - Buffer.byteLength(value);
    const extras = [...compactExtras(results, args, ctx)];
    for (const [index, { row, prefix, text, anchor }] of extras.entries()) {
      const available = Math.floor(remaining / (extras.length - index)) - Buffer.byteLength(prefix) - 1;
      const excerpt = byteExcerpt(text, available, anchor);
      if (!excerpt) continue;
      const line = prefix + excerpt;
      compact.set(row, line);
      remaining -= Buffer.byteLength(line) + 1;
    }
    return payload(truncated);
  }
  if (!compact) {
    for (const result of results) {
      const representatives = result.groups?.flatMap((group) => group.representative ? [group.representative] : []) ?? [];
      for (const row of [...(result.hits ?? []), ...representatives]) {
        for (const key of ["text", "rbdesc", "kbdescription"] as const) {
          const content = row[key];
          if (content && Array.from(content).length > 120) row[key] = clip(content, 119) + "…";
        }
        for (const snippet of row.snippets ?? []) {
          if (Array.from(snippet.text).length <= 120) continue;
          snippet.text = clipExcerpt(snippet.text, 120, snippet.match);
          delete snippet.match;
        }
      }
    }
  }
  value = payload(true);
  while (Buffer.byteLength(value) > budget) {
    const size = Buffer.byteLength(value);
    let list: { result: SourceResult; key: "machines" | "repositories" | "hits" | "groups"; length: number } | undefined;
    for (const result of results) {
      const keys = args.status ? ["machines", "repositories"] as const : ["hits", "groups"] as const;
      for (const key of keys) {
        if (key === "hits" && result.source === "sessions" && !args.json && !args.all_matches) continue;
        if (key === "groups" && (result.source !== "sessions" || !args.json && args.all_matches)) continue;
        const length = result[key]?.length ?? 0;
        if (length > (list?.length ?? 0)) list = { result, key, length };
      }
    }
    if (!list) {
      const message = compact ? "--max-output קטן מכדי להציג פרטי פתיחה" : "--max-output קטן מכדי להציג את מצב הבקשה";
      parserError(message, "ask", warnings.map((warning) => warning + "\n").join(""));
    }
    const { result, key, length } = list;
    const keep = Math.min(length - 1, Math.floor(length * budget / size));
    result[key]!.length = keep;
    if (key === "machines") {
      result.last_sync = Object.fromEntries(result.machines!.map((row) => [row.id, row.last_success_at]));
    }
    if (!args.status) result.truncated = true;
    if (key === "hits") {
      result.shown = keep;
      if (result.source === "knowledge") {
        result.groups = KNOWLEDGE_GROUPS.flatMap((group) => {
          const shown = result.hits!.filter((hit) => hit.group === group).length;
          return shown ? [{ group, shown }] : [];
        });
      } else if (result.source === "sessions") {
        result.groups = result.groups!.filter((group) => (group.hit_index ?? -1) < keep);
      }
    }
    value = payload(true);
  }
  return value;
}
