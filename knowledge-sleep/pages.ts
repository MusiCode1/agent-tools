/** Chooses groups of related knowledge pages for the nightly check of the documents themselves. No session is involved. */
import { createHash } from "node:crypto";
import { dirname, join, normalize } from "node:path";
import { render, shownLines, type Source } from "./bundle";
import type { Config } from "./config";
import type { Knowledge } from "./knowledge";

export type Page = { path: string; blob: string; body: string; title: string; history: boolean; links: Set<string> };
export type Queue = "changed" | "history" | "unscanned" | "given";
export type Group = { id: string; queue: Queue; paths: string[] };
/** Pairs of page versions that were already shown together, each with the run that did it. */
export type Coverage = Record<string, string>;
export type PageBundle = { text: string; sources: Source[]; cases: Group[]; withheld: number; cut: number };

const GROUP_PAGES = 4;
const NEIGHBOURS = 6;
/** Links to and from a page with more links than this say little about it. */
const HUB = 30;

const pairKey = (a: Page, b: Page) => createHash("sha256").update([a.blob + a.path, b.blob + b.path].sort().join("\n")).digest("hex").slice(0, 16);

const field = (body: string, name: string) => new RegExp(`^${name}:\\s*["']?(.*?)["']?\\s*$`, "m").exec(/^---\n[\s\S]*?\n---/.exec(body)?.[0] ?? "")?.[1];

/** Every page that may be shown, with its links resolved. A name that fits several pages is not a link. */
export function readPages(knowledge: Knowledge): Map<string, Page> {
  const pages = new Map<string, Page>();
  for (const { path, blob, body } of knowledge.pages()) {
    if (/(?:^|\/)INDEX\.md$/.test(path)) continue; // Generated lists.
    pages.set(path, { path, blob, body, title: field(body, "title") ?? /^# (.+)$/m.exec(body)?.[1] ?? "", links: new Set(),
      history: field(body, "lifecycle") === "history" || path.includes("/היסטוריה/") });
  }
  const names = new Map<string, string | null>();
  const name = (key: string | undefined, path: string) => { const k = key?.trim().toLowerCase(); if (k) names.set(k, names.has(k) && names.get(k) !== path ? null : path); };
  for (const p of pages.values()) {
    name(p.path.replace(/\.md$/, ""), p.path); name(p.path.split("/").pop()!.replace(/\.md$/, ""), p.path);
    name(p.title, p.path); name(field(p.body, "permalink"), p.path);
  }
  for (const p of pages.values()) {
    const add = (path: string | null | undefined) => { if (path && path !== p.path && pages.has(path)) p.links.add(path); };
    for (const m of p.body.matchAll(/\[\[([^\]|#\n]+)[^\]\n]*\]\]/g)) add(names.get(m[1]!.trim().toLowerCase().replace(/\.md$/, "")));
    for (const m of p.body.matchAll(/\]\(<?([^)>#\n]+\.md)(?:#[^)>]*)?>?\)/g)) {
      let target = m[1]!; try { target = decodeURI(target); } catch { /* Kept as it is written. */ }
      if (!/^[a-z]+:/i.test(target)) add(normalize(join(dirname(p.path), target)));
    }
  }
  return pages;
}

/** Linked pages, in a fixed order: current and historical together, then the same directory, then links in both directions. */
const distance = (a: Page, b: Page) => (a.history !== b.history ? 0 : 8) + (dirname(a.path) === dirname(b.path).replace(/\/היסטוריה$/, "") || dirname(b.path) === dirname(a.path).replace(/\/היסטוריה$/, "") ? 0 : 2);
function neighbours(pages: Map<string, Page>): Map<string, Page[]> {
  const incoming = new Map<string, Set<string>>();
  for (const p of pages.values()) for (const l of p.links) incoming.set(l, (incoming.get(l) ?? new Set()).add(p.path));
  const degree = (p: Page) => p.links.size + (incoming.get(p.path)?.size ?? 0);
  return new Map([...pages.values()].map((p) => {
    const rank = (o: Page) => distance(p, o) + (degree(o) > HUB ? 4 : 0) + (p.links.has(o.path) && o.links.has(p.path) ? 0 : 1);
    const all = [...new Set([...p.links, ...incoming.get(p.path) ?? []])].map((path) => pages.get(path)!).filter((o) => !(o.history && p.history)); // Two old pages mislead nobody.
    return [p.path, all.sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : 1)).slice(0, NEIGHBOURS)];
  }));
}

/**
 * Takes one group in turn from three queues: pages that changed lately, historical pages and those that link to them,
 * and the rest by path. A group is a page with linked pages that it was not yet compared with in their present versions.
 */
export function* choose(pages: Map<string, Page>, changed: string[], covered: Coverage): Generator<Omit<Group, "id">> {
  const near = neighbours(pages), done = new Set(Object.keys(covered));
  const history = [...pages.values()].filter((p) => p.history || near.get(p.path)!.some((n) => n.history));
  const closest = (p: Page) => Math.min(...near.get(p.path)!.map((n) => distance(p, n)));
  const queues: [Queue, Page[]][] = [
    ["changed", [...new Set(changed)].flatMap((path) => pages.get(path) ?? [])],
    ["history", history.sort((a, b) => closest(a) - closest(b) || Number(a.history) - Number(b.history) || (a.path < b.path ? -1 : 1))],
    ["unscanned", [...pages.values()].sort((a, b) => a.path < b.path ? -1 : 1)],
  ];
  while (queues.some(([, q]) => q.length)) for (const [queue, waiting] of queues) {
    while (waiting.length) {
      const seed = waiting[0]!;
      const open = near.get(seed.path)!.filter((n) => !done.has(pairKey(seed, n))).slice(0, GROUP_PAGES - 1);
      if (!open.length) { waiting.shift(); continue; }
      const group = [seed, ...open];
      pairs(group).forEach((k) => done.add(k));
      yield { queue, paths: group.map((p) => p.path) };
      break;
    }
  }
}

const pairs = (group: Page[]) => group.flatMap((a, i) => group.slice(i + 1).map((b) => pairKey(a, b)));
/** Pairs that the given groups showed together. */
export const covers = (groups: Group[], pages: Map<string, Page>, run: string): Coverage =>
  Object.fromEntries(groups.flatMap((g) => pairs(g.paths.map((p) => pages.get(p)!))).map((k) => [k, run]));

/** Pairs of old versions can not come back, so they are forgotten. */
export function current(covered: Coverage, pages: Map<string, Page>): { covered: Coverage; total: number } {
  const wanted = new Set<string>(), alive = new Set<string>();
  const near = neighbours(pages);
  for (const p of pages.values()) for (const n of near.get(p.path)!) wanted.add(pairKey(p, n));
  // Pages of one group are also pairs, though they need not be linked to each other.
  const all = [...pages.values()];
  for (const p of all) for (const n of near.get(p.path)!) for (const m of near.get(p.path)!) if (n !== m) alive.add(pairKey(n, m));
  return { covered: Object.fromEntries(Object.entries(covered).filter(([k]) => wanted.has(k) || alive.has(k))), total: wanted.size };
}
export const coveredLinks = (covered: Coverage, pages: Map<string, Page>) => {
  const near = neighbours(pages), keys = new Set<string>();
  for (const p of pages.values()) for (const n of near.get(p.path)!) { const k = pairKey(p, n); if (k in covered) keys.add(k); }
  return keys.size;
};

export function bundlePages(groups: Iterable<Omit<Group, "id">>, pages: Map<string, Page>, config: Config, limits: { inputChars: number; pageChars: number }): PageBundle {
  const deny = config.deny.filter((d) => !d.words).map((d) => new RegExp(d.pattern, "iu"));
  const denied = (s: string) => deny.some((re) => re.test(s));
  const sources = new Map<string, Source>(), refused = new Set<string>(), cut = new Set<string>(), cases: Group[] = [];
  const source = (path: string): Source | null => {
    if (sources.has(path)) return sources.get(path)!;
    if (refused.has(path)) return null;
    const lines = denied(path) ? null : shownLines(pages.get(path)!.body, denied);
    if (!lines?.length) { refused.add(path); return null; }
    const kept: Source["lines"] = [];
    let size = 0;
    for (const line of lines) {
      size += line.text.length + 8;
      if (size > limits.pageChars) { cut.add(path); break; }
      kept.push(line);
    }
    return { id: "", kind: "document", label: path, lines: kept };
  };
  let used = 0;
  for (const g of groups) {
    const shown = g.paths.flatMap((path) => { const s = source(path); return s ? [s] : []; });
    if (shown.length < 2) continue;
    const added = shown.filter((s) => !sources.has(s.label));
    const size = added.reduce((n, s) => n + render(s).length + 6, 200);
    if (used + size > limits.inputChars) break;
    used += size;
    for (const s of added) { s.id = `D${sources.size + 1}`; sources.set(s.label, s); }
    cases.push({ id: `G${cases.length + 1}`, queue: g.queue, paths: shown.map((s) => s.label) });
  }
  const list = [...sources.values()];
  const text = [
    ...cases.map((g) => `[${g.id}] pages to compare: ${g.paths.map((p) => `${sources.get(p)!.id}=${p}`).join(" · ")}`), "",
    ...list.map((s) => render(s) + (cut.has(s.label) ? "\n[the rest of this page is not shown]" : "")),
  ].join("\n\n");
  return { text, sources: list, cases, withheld: refused.size, cut: list.filter((s) => cut.has(s.label)).length };
}
