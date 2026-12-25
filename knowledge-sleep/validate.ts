/** Checks a model answer without a model. What cannot be proved from the input is dropped and counted. */
import { clean } from "./clean";
import type { Bundle, Source } from "./bundle";
import type { Knowledge } from "./knowledge";

export const CATEGORIES = ["missing_knowledge", "stale_knowledge", "hard_to_find", "truncated_or_unused"] as const;
export const VERDICTS = [...CATEGORIES, "no_problem"] as const;
const CONFIDENCE = ["low", "medium", "high"] as const;

export type Proposal = {
  cases: string[]; category: typeof CATEGORIES[number]; target: string; problem: string; change: string;
  evidence: { source: string; quote: string; shows: string; location?: string }[]; could_refute: string; confidence: typeof CONFIDENCE[number];
};
export type Verdict = { case: string; verdict: typeof VERDICTS[number]; reason: string };
export type Previous = { target: string; category: string; text: string };

const text = (max: number) => ({ type: "string", minLength: 1, maxLength: max });
const object = <P extends Record<string, unknown>>(properties: P) => ({ type: "object", additionalProperties: false, properties, required: Object.keys(properties) });
export const SCHEMA = object({
  verdicts: { type: "array", items: object({ case: text(6), verdict: { type: "string", enum: VERDICTS }, reason: text(400) }) },
  proposals: { type: "array", items: object({
    cases: { type: "array", minItems: 1, items: text(6) }, category: { type: "string", enum: CATEGORIES }, target: text(300),
    problem: text(700), change: text(1500),
    evidence: { type: "array", minItems: 1, maxItems: 6, items: object({ source: text(6), quote: text(500), shows: text(400) }) },
    could_refute: text(600), confidence: { type: "string", enum: CONFIDENCE },
  }) },
});

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

/** Where a quotation is, or null. It must be inside one line: joining lines would create sentences nobody wrote. */
export function find(source: Source, quote: string): string | null {
  const line = lineOf(source, quote);
  if (!line) return null;
  return source.kind === "document" ? `${source.label}:${line.n}` : source.kind === "commit" ? source.label : source.id;
}
function lineOf(source: Source, quote: string) {
  const wanted = flat(quote.replace(/^\s*\d+\| /, ""));
  return wanted.length < 8 ? undefined : source.lines.find((l) => flat(l.text).includes(wanted));
}
/** The queries and counters of a case show how the search went, not what is true. The agent's words can. */
function canContradict(source: Source, quote: string): boolean {
  if (source.kind !== "case") return true;
  const said = /^agent (?:before|after) the search: (?!\[(?:none|withheld)\]$)(.*)$/.exec(flat(lineOf(source, quote)?.text ?? ""))?.[1];
  const words = flat(quote).replace(/^agent (?:before|after) the search: ?/, "");
  return said !== undefined && words.length >= 8 && said.includes(words);
}

const tokens = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
export function similar(a: string, b: string): number {
  const x = tokens(a), y = tokens(b);
  const both = [...x].filter((t) => y.has(t)).length;
  return both / (x.size + y.size - both || 1);
}

function shape(value: any, schema: any): boolean {
  if (schema.type === "object") return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every((k) => k in schema.properties) && schema.required.every((k: string) => shape(value[k], schema.properties[k]));
  if (schema.type === "array") return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? Infinity)
    && value.every((v) => shape(v, schema.items));
  return typeof value === "string" && (schema.enum ? schema.enum.includes(value) : value.trim().length > 0 && value.length <= schema.maxLength);
}

const safe = (s: string) => { try { return clean(s); } catch { return "[withheld]"; } };

function reject(p: any, bundle: Bundle, knowledge: Knowledge, earlier: Previous[]): string | null {
  if (!shape(p, SCHEMA.properties.proposals.items)) return "schema";
  const proposal = p as Proposal;
  if (proposal.cases.some((id) => !bundle.cases.some((c) => c.id === id))) return "unknown_case";
  const target = proposal.target;
  if (!knowledge.allowed(target) || /^\/|\/$|\n/.test(target)) return "target_path";
  const exists = knowledge.type(target) === "blob";
  if (!exists) {
    const parent = target.split("/").slice(0, -1).join("/");
    if (proposal.category !== "missing_knowledge" || !target.endsWith(".md") || knowledge.type(parent) !== "tree") return "target_missing";
  }
  const cited = new Set<string>();
  for (const e of proposal.evidence) {
    const source = bundle.sources.find((s) => s.id === e.source);
    const location = source && find(source, e.quote);
    if (!location) return "quote_not_found";
    e.location = location; cited.add(source!.id);
  }
  if (![...cited].some((id) => proposal.cases.includes(id))) return "no_case_evidence";
  if (proposal.category === "stale_knowledge") {
    // Age is not evidence. The page must be quoted, and so must something that contradicts it.
    const page = bundle.sources.find((s) => s.kind === "document" && s.label === target);
    const against = proposal.evidence.some((e) => { const s = bundle.sources.find((x) => x.id === e.source)!; return s !== page && canContradict(s, e.quote); });
    if (!page || !cited.has(page.id) || !against) return "stale_without_contradiction";
  }
  try { for (const s of [proposal.problem, proposal.change, proposal.could_refute, ...proposal.evidence.map((e) => e.shows)]) if (clean(s) !== s) return "private_content"; } catch { return "private_content"; }
  const body = proposal.problem + " " + proposal.change;
  if (earlier.some((o) => o.target === target && similar(o.text, body) >= 0.4)) return "duplicate";
  return null;
}

export function validate(answer: any, bundle: Bundle, knowledge: Knowledge, previous: Previous[], limit: number) {
  const rejected: Record<string, number> = {};
  const count = (reason: string) => { rejected[reason] = (rejected[reason] ?? 0) + 1; };
  if (!answer || !Array.isArray(answer.proposals) || !Array.isArray(answer.verdicts)) throw new Error("answer is not in the agreed format");
  const verdicts = (answer.verdicts as any[]).filter((v) => shape(v, SCHEMA.properties.verdicts.items) && bundle.cases.some((c) => c.id === v.case)).map((v) => ({ ...v, reason: safe(v.reason) })) as Verdict[];
  const accepted: Proposal[] = [];
  const order = (p: any) => -CONFIDENCE.indexOf(p?.confidence);
  for (const p of [...answer.proposals].sort((a, b) => order(a) - order(b))) {
    const earlier = [...previous, ...accepted.map((a) => ({ target: a.target, category: a.category, text: a.problem + " " + a.change }))];
    const reason = reject(p, bundle, knowledge, earlier);
    if (reason) count(reason);
    else if (accepted.length >= limit) count("over_limit");
    else accepted.push(p);
  }
  const judged = new Map(verdicts.map((v) => [v.case, v]));
  return { accepted, proposed: answer.proposals.length as number, rejected, verdicts: [...judged.values()], unjudged: bundle.cases.length - judged.size };
}
