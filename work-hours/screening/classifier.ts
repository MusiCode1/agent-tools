/**
 * A small text classifier that runs on any CPU: word and character TF-IDF with logistic regression.
 * There are only some hundreds of examples and far more features, so it is solved exactly over the examples instead of the features.
 */
export type Example = { group: string; text: string; work: boolean };
type Sparse = Map<string, number>;

function words(text: string): string[] {
  const w = text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
  return [...w, ...w.slice(1).map((x, i) => `${w[i]} ${x}`)];
}
/** Runs of two to five letters inside each word, with its borders, so Hebrew prefixes and typing errors still match. */
function letters(text: string): string[] {
  const out: string[] = [];
  for (const word of text.toLowerCase().split(/\s+/u).filter(Boolean)) {
    const chars = [" ", ...word, " "];
    for (let n = 2; n <= 5; n++) {
      out.push(chars.slice(0, n).join(""));
      for (let i = 1; i + n <= chars.length; i++) out.push(chars.slice(i, i + n).join(""));
      if (chars.length <= n) break;
    }
  }
  return out;
}
const tally = (terms: string[]) => { const m: Sparse = new Map(); for (const t of terms) m.set(t, (m.get(t) ?? 0) + 1); return m; };

/** Weights learned from `docs`, as a function that turns any counts into a vector of length one. */
function tfidf(docs: Sparse[], minDocs: number, limit: number): (doc: Sparse) => Sparse {
  const inDocs: Sparse = new Map(), total: Sparse = new Map();
  for (const d of docs) for (const [t, n] of d) { inDocs.set(t, (inDocs.get(t) ?? 0) + 1); total.set(t, (total.get(t) ?? 0) + n); }
  const kept = [...inDocs].filter(([, n]) => n >= minDocs).sort((a, b) => total.get(b[0])! - total.get(a[0])! || (a[0] < b[0] ? -1 : 1)).slice(0, limit);
  const weight = new Map(kept.map(([t, n]) => [t, Math.log((1 + docs.length) / (1 + n)) + 1]));
  return (doc) => {
    const out: Sparse = new Map(); let sum = 0;
    for (const [t, n] of doc) { const w = weight.get(t); if (w !== undefined) { const v = (1 + Math.log(n)) * w; out.set(t, v); sum += v * v; } }
    for (const [t, v] of out) out.set(t, v / Math.sqrt(sum));
    return out;
  };
}

/** Solves (K + D) x = y for two right sides, by Cholesky. K is symmetric and is not changed. */
function solve(k: Float64Array[], d: Float64Array, right: Float64Array[]): Float64Array[] {
  const n = d.length, l = k.map((row, i) => { const r = row.slice(0, i + 1); r[i]! += d[i]!; return r; });
  for (let i = 0; i < n; i++) for (let j = 0, a = l[i]!; j <= i; j++) {
    const b = l[j]!; let s = a[j]!;
    for (let m = 0; m < j; m++) s -= a[m]! * b[m]!;
    a[j] = i === j ? Math.sqrt(s) : s / b[j]!;
  }
  return right.map((y) => {
    const x = y.slice();
    for (let i = 0; i < n; i++) { for (let m = 0; m < i; m++) x[i]! -= l[i]![m]! * x[m]!; x[i]! /= l[i]![i]!; }
    for (let i = n - 1; i >= 0; i--) { for (let m = i + 1; m < n; m++) x[i]! -= l[m]![i]! * x[m]!; x[i]! /= l[i]![i]!; }
    return x;
  });
}

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
const C = 8; // How much the examples weigh against keeping the weights small. From the December trial.

type Counts = { words: Sparse; letters: Sparse };
function train(docs: Counts[], work: boolean[]): (doc: Counts) => number {
  const w = tfidf(docs.map((d) => d.words), 2, Infinity), l = tfidf(docs.map((d) => d.letters), 3, 60_000);
  const n = docs.length, sides = docs.map((d) => [w(d.words), l(d.letters)]);
  const k = Array.from({ length: n }, () => new Float64Array(n));
  for (const side of [0, 1]) {
    const postings = new Map<string, [number, number][]>();
    sides.forEach((s, i) => { for (const [t, v] of s[side]!) { const p = postings.get(t); if (p) p.push([i, v]); else postings.set(t, [[i, v]]); } });
    for (const p of postings.values()) for (const [i, v] of p) { const row = k[i]!; for (const [j, u] of p) row[j]! += v * u; }
  }
  const positive = work.filter(Boolean).length, cost = work.map((y) => C * n / (2 * (y ? positive : n - positive)));
  let a = new Float64Array(n), bias = 0, z = new Float64Array(n);
  for (let step = 0; step < 60; step++) {
    const d = new Float64Array(n), target = new Float64Array(n), ones = new Float64Array(n).fill(1);
    for (let i = 0; i < n; i++) {
      const p = sigmoid(z[i]!), spread = Math.max(p * (1 - p), 1e-6);
      d[i] = 1 / (cost[i]! * spread); target[i] = z[i]! + ((work[i] ? 1 : 0) - p) / spread;
    }
    const [forTarget, forOnes] = solve(k, d, [target, ones]) as [Float64Array, Float64Array];
    bias = forTarget.reduce((s, v) => s + v, 0) / forOnes.reduce((s, v) => s + v, 0);
    a = forTarget.map((v, i) => v - bias * forOnes[i]!);
    const next = k.map((row) => row.reduce((s, v, j) => s + v * a[j]!, bias));
    const moved = Math.max(...next.map((v, i) => Math.abs(v - z[i]!)));
    z = Float64Array.from(next);
    if (moved < 1e-6) break;
  }
  const weights = [new Map<string, number>(), new Map<string, number>()];
  sides.forEach((s, i) => s.forEach((side, x) => { for (const [t, v] of side) weights[x]!.set(t, (weights[x]!.get(t) ?? 0) + v * a[i]!); }));
  const dot = (doc: Sparse, x: number) => { let s = 0; for (const [t, v] of doc) s += v * (weights[x]!.get(t) ?? 0); return s; };
  return (doc) => sigmoid(bias + dot(w(doc.words), 0) + dot(l(doc.letters), 1));
}

/**
 * The chance that each example is work, always from a model that did not see its conversation. `more` is only learned from.
 * `null` when there is nothing to learn, because all examples are of one kind.
 */
export function outsideScores(examples: Example[], more: Example[], folds = 5): number[] | null {
  const count = (e: Example): Counts => ({ words: tally(words(e.text)), letters: tally(letters(e.text)) });
  const docs = examples.map(count), extra = more.map(count), sizes = new Map<string, number>();
  for (const e of examples) sizes.set(e.group, (sizes.get(e.group) ?? 0) + 1);
  const load = new Array<number>(folds).fill(0), foldOf = new Map<string, number>();
  for (const [group, size] of [...sizes].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    const fold = load.indexOf(Math.min(...load)); load[fold]! += size; foldOf.set(group, fold);
  }
  const out = new Array<number>(examples.length).fill(0);
  for (let fold = 0; fold < folds; fold++) {
    const inside = examples.flatMap((e, i) => foldOf.get(e.group) === fold ? [i] : []);
    if (!inside.length) continue;
    const seen = new Set(inside.map((i) => examples[i]!.group));
    const from = [...examples.flatMap((e, i) => seen.has(e.group) ? [] : [{ doc: docs[i]!, work: e.work }]), ...more.flatMap((e, i) => seen.has(e.group) ? [] : [{ doc: extra[i]!, work: e.work }])];
    if (new Set(from.map((x) => x.work)).size < 2) return null;
    const score = train(from.map((x) => x.doc), from.map((x) => x.work));
    for (const i of inside) out[i] = score(docs[i]!);
  }
  return out;
}
