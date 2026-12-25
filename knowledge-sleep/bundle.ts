/** Builds the only text that the model receives. Every part has an id, so a quotation can be checked later. */
import { isFlag } from "./ask";
import { clean } from "./clean";
import type { Config } from "./config";
import type { Episode } from "./episodes";
import type { Knowledge } from "./knowledge";
import { hideUnknown, vocabulary } from "./vocabulary";

export type Case = { id: string; episode: Episode; score: number; signals: string[] };
/** `lines` keeps the line number in the source file. A case has none. */
export type Source = { id: string; kind: "case" | "document" | "commit"; label: string; lines: { n: number | null; text: string }[] };
export type Bundle = { text: string; sources: Source[]; cases: Case[]; rejected: number; overBudget: number };

const DOCUMENT_LINES = 45;
const LINE_CHARS = 400;
const DENIED_LINES = 3;

export function render(source: Source): string {
  return `[${source.id}] ${source.label}\n` + source.lines.map((l) => (l.n === null ? "" : `${l.n}| `) + l.text).join("\n");
}

/** Which lines of a page may be shown, or null when the page is left out whole. */
function permitted(lines: string[], denied: (s: string) => boolean): { hidden: Set<number>; front: number } | null {
  if (lines.some((l) => l.includes("PRIVATE KEY-----"))) return null; // Its lines are not recognisable one by one.
  const bad = lines.flatMap((line, i) => denied(line) ? [i] : []);
  // One mention is a mention. Several mean that this is what the document is about.
  if (bad.length >= DENIED_LINES) return null;
  const hidden = new Set(bad.flatMap((i) => [i - 1, i, i + 1]));
  const front = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (bad.some((i) => i <= front)) return null; // The document describes itself this way.
  // A heading speaks for everything up to the next heading of its level. `#` in a code block is not a heading.
  let fenced = false;
  const level = lines.map((line) => { if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced; return fenced ? 0 : /^(#{1,6})\s/.exec(line)?.[1]!.length ?? 0; });
  for (const i of bad) if (level[i]) for (let j = i + 1; j < lines.length && !(level[j] && level[j]! <= level[i]!); j++) hidden.add(j);
  return { hidden, front };
}

const FRONT = /^(?:title|description|keywords|aliases|tags|kind|lifecycle|date|name)\s*:/;
const shown = (line: string, max = LINE_CHARS) => clean(line).slice(0, max);

/** A whole page without the lines that may not be shown. Null when nothing of it may be. */
export function shownLines(body: string, denied: (s: string) => boolean): { n: number; text: string }[] | null {
  const lines = body.split("\n"), p = permitted(lines, denied);
  if (!p) return null;
  try { return lines.flatMap((line, i) => line.trim() && !p.hidden.has(i) && (i > p.front || FRONT.test(line)) ? [{ n: i + 1, text: shown(line, 3000) }] : []); }
  catch { return null; } // A line that cannot be cleaned.
}

function excerpt(body: string, terms: string[], denied: (s: string) => boolean): { n: number; text: string }[] {
  const lines = body.split("\n"), p = permitted(lines, denied);
  if (!p) return [];
  const wanted = new Set<number>();
  lines.forEach((line, i) => {
    if (i <= p.front && FRONT.test(line)) wanted.add(i);
    if (i > p.front && /^#{1,3} /.test(line) && wanted.size < 20) wanted.add(i);
  });
  const tokens = [...new Set(terms.join(" ").toLowerCase().match(/[\p{L}\p{N}_.-]{3,}/gu) ?? [])];
  const weight = lines.map((line, i) => ({ i, hits: i > p.front ? tokens.filter((t) => line.toLowerCase().includes(t)).length : 0 }))
    .filter((w) => w.hits).sort((a, b) => b.hits - a.hits || a.i - b.i);
  for (const { i } of weight) {
    if (wanted.size >= DOCUMENT_LINES) break;
    for (const j of [i - 1, i, i + 1]) if (lines[j]?.trim()) wanted.add(j);
  }
  return [...wanted].sort((a, b) => a - b).filter((i) => !p.hidden.has(i)).slice(0, DOCUMENT_LINES + 2).map((i) => ({ n: i + 1, text: shown(lines[i]!) }));
}

export function build(ranked: Omit<Case, "id">[], knowledge: Knowledge, commits: ReturnType<Knowledge["commits"]>, config: Config): Bundle {
  const deny = config.deny.filter((d) => !d.words).map((d) => new RegExp(d.pattern, "iu")), words = config.deny.map((d) => new RegExp(d.pattern, "iu"));
  const denied = (s: string) => deny.some((re) => re.test(s));
  const inRepo = config.knowledge.repo.split("/").pop()!;
  const relative = (path: string) => path.startsWith(inRepo + "/") ? path.slice(inRepo.length + 1) : "";
  const shownPages = new Set<string>();
  const known = ranked.length ? vocabulary(knowledge.pages().flatMap(({ path, body }) => {
    const lines = body.split("\n"), p = denied(path) ? null : permitted(lines, denied);
    if (!p) return [];
    shownPages.add(path);
    return [path, ...lines.filter((_, i) => !p.hidden.has(i))];
  })) : new Set<string>();
  /** A page that is left out whole is not named either. */
  const visible = (path: string) => shownPages.has(path);
  const prose = (text: string) => words.some((re) => re.test(text)) ? "[withheld]" : hideUnknown(clean(text), known).replace(/\s+/g, " ");
  /** A listed path comes from printed text, so only a real page of the knowledge base is repeated. */
  const showListed = (path: string) => visible(relative(path)) ? clean(relative(path)) : `[another file in ${path.split("/")[0]}]`;
  const showOpened = (project: string, path: string) => project === inRepo ? visible(path) ? clean(path) : "[path withheld]" : prose(path);
  const flag = (text: string) => { const [name = ""] = text.split("=", 1); return (isFlag(name) ? name : "[flag]") + (name === text ? "" : `=${prose(text.slice(name.length + 1))}`); };
  const documents = new Map<string, Source>();
  const cases: Case[] = [], sources: Source[] = [];
  let used = 0, rejected = 0, overBudget = 0;

  for (const candidate of ranked) {
    if (cases.length >= config.limits.cases) break;
    const e = candidate.episode;
    const id = `C${cases.length + 1}`;
    let own: Source, added: [string, Source][] = [];
    try {
      const terms = e.queries.map((q) => q.term);
      const opened = e.opened.filter((o) => o.project === inRepo).map((o) => o.path);
      const listed = [...e.queries[0]!.paths.slice(0, 3), ...e.queries.at(-1)!.paths.slice(0, 2)].map(relative);
      const included: string[] = [];
      for (const path of [...new Set([...opened.slice(0, 4), ...listed])]) {
        if (!visible(path) || included.length >= 6) continue;
        const shared = documents.get(path);
        if (shared) { included.push(`${shared.id}=${path}`); continue; }
        const body = knowledge.read(path);
        if (body === null) continue;
        const doc: Source = { id: `D${documents.size + added.length + 1}`, kind: "document", label: path, lines: excerpt(body, terms, denied) };
        if (!doc.lines.length) continue;
        added.push([path, doc]); included.push(`${doc.id}=${path}`);
      }
      const text = [
        `client: ${e.client} · project: ${e.project} · signals: ${candidate.signals.join(", ") || "none"}`,
        ...e.queries.flatMap((q, i) => [
          `query ${i + 1}: ${prose(q.term)}`,
          `  flags: ${q.flags.map(flag).join(" ") || "none"} · result: ${q.observed ? Object.entries(q.sources).map(([s, n]) => `${s}=${n}`).join(" ") || "no sources" : "not observed"}` +
            `${q.problems.length ? ` · problems: ${q.problems.join(",")}` : ""}${q.piped ? " · output cut by a pipe" : ""}`,
          ...q.paths.slice(0, 8).map((p) => `  listed: ${showListed(p)}`),
        ]),
        ...e.opened.map((o) => `opened later: ${o.project}: ${showOpened(o.project, o.path)}`),
        ...(e.openedElsewhere ? [`opened later outside the listed projects: ${e.openedElsewhere}`] : []),
        `documents: ${included.join(" · ") || "none"}`,
      ];
      own = { id, kind: "case", label: "search episode", lines: text.map((t) => ({ n: null, text: t.slice(0, 900) })) };
    } catch { rejected++; continue; }
    const size = [own, ...added.map(([, d]) => d)].reduce((n, s) => n + render(s).length, 0);
    if (used + size > config.limits.inputChars) { overBudget++; continue; }
    used += size;
    cases.push({ id, ...candidate });
    sources.push(own);
    added.forEach(([path, doc]) => documents.set(path, doc));
  }
  sources.push(...documents.values());
  // Commits that touched a document in the bundle can show that it changed. Others are only counted in the report.
  for (const c of commits) {
    const touched = c.paths.filter((p) => documents.has(p));
    // The subject speaks for every file of the commit, also for one that may not be shown.
    if (!touched.length || words.some((re) => re.test(c.subject)) || !c.paths.every((p) => knowledge.describable(p) && !denied(p))) continue;
    try {
      const commit: Source = { id: `K${sources.filter((s) => s.kind === "commit").length + 1}`, kind: "commit", label: `commit ${c.hash}`,
        lines: [{ n: null, text: clean(c.subject) }, ...touched.map((p) => ({ n: null, text: `changed: ${p}` }))] };
      used += render(commit).length;
      if (used > config.limits.inputChars) break;
      sources.push(commit);
    } catch { /* A subject that cannot be cleaned is left out. */ }
  }
  return { text: sources.map(render).join("\n\n"), sources, cases, rejected, overBudget };
}
