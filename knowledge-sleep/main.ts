/** One night: learn from the searches, check the pages, report. The two parts do not depend on each other. Standard output holds numbers only. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { build, type Bundle, type Case } from "./bundle";
import { analyse, checkAccount, quota, wasSaved, type Answer } from "./claude";
import { collect } from "./collect";
import { loadConfig, type Config } from "./config";
import { cleanEpisode, rank, type Episode } from "./episodes";
import { Knowledge } from "./knowledge";
import { bundlePages, choose, coveredLinks, covers, current, readPages, type Group } from "./pages";
import { markdown, type PagesSummary, type Part, type Summary } from "./report";
import { directory, expire, load, save, write, type State } from "./state";
import { PAGE_SCHEMA, remember, validate, type Verdict } from "./validate";

/** Selected cases of a night without analysis get another chance for this long. */
const CARRY_MS = 3 * 864e5;

export type Options = {
  analysis: boolean; scheduled: boolean; firstDays: number; now?: number; fetch?: boolean;
  only?: "searches" | "pages";
  /** Groups of pages to compare in place of the nightly choice, to measure the check on known pages. */
  groups?: string[][];
};

type Night = { config: Config; options: Options; root: string; raw: string; run: string; started: number; state: State; knowledge: () => Knowledge };

/** Runs one analysis when the account and the quota allow it. Every part measures for itself. */
function consult(config: Config, s: Summary | PagesSummary, enabled: boolean, ask: () => Answer): Answer & { ok: true } | null {
  const skip = (reason: string) => { s.status = "analysis_skipped"; s.reason = reason; return null; };
  if (!enabled) return skip("disabled");
  const account = checkAccount(config.claude);
  if (account) return skip(account);
  s.quotaBefore = quota(config.claude);
  if (!s.quotaBefore.ok) return skip("quota_unreadable");
  if (s.quotaBefore.free < config.claude.minFreePercent) return skip("low_quota");
  const answer = ask();
  s.quotaAfter = quota(config.claude);
  s.sessionSaved = wasSaved(config.sessions.claude, answer.session);
  if (!answer.ok) { s.status = "analysis_failed"; s.reason = answer.reason; return null; }
  s.tokens = { input: answer.input, output: answer.output };
  return answer;
}

function judged(s: Summary | PagesSummary, checked: ReturnType<typeof validate>) {
  s.proposed = checked.proposed; s.shown = checked.accepted.length; s.rejectedProposals = checked.rejected; s.unjudged = checked.unjudged;
  s.verdicts = checked.verdicts.reduce((n, v) => ({ ...n, [v.verdict]: (n[v.verdict] ?? 0) + 1 }), {} as Record<string, number>);
  s.status = "complete";
}

const keep = (part: Part, checked: ReturnType<typeof validate>) => { part.proposals = checked.accepted; part.verdicts = checked.verdicts; };

function searches(n: Night, s: Summary, part: Part, at: (stage: string) => void): Bundle {
  const { config, options, root, raw, run, started } = n;
  const since = n.state.cursor ?? started - options.firstDays * 864e5;
  at("collect");
  const { episodes, counts, next, allowed } = collect(config, n.state, started, options.firstDays);
  s.collected = counts;
  let unclean = 0;
  const ranked = rank(episodes.flatMap((e) => { try { return [cleanEpisode(e)]; } catch { unclean++; return []; } }));
  const promising = ranked.filter((r) => r.score > 0);
  s.withoutSignal = ranked.length - promising.length;
  // Cases reach the disk before the cursor moves. A crash between the two repeats the collection and loses nothing.
  write(join(raw, "cases.json"), JSON.stringify(promising));
  n.state = { ...next, pending: [...n.state.pending, run] };
  save(root, n.state);

  at("knowledge");
  const knowledge = n.knowledge();
  s.revision = knowledge.revision; s.revisionFresh = knowledge.fetched;
  const commits = knowledge.commits(since, started);
  s.commits = commits.length;
  s.undatedPages = knowledge.undated(raw)?.length ?? null;

  at("bundle");
  const stored = (id: string) => existsSync(join(root, "raw", id, "cases.json")) ? JSON.parse(readFileSync(join(root, "raw", id, "cases.json"), "utf8")) as Omit<Case, "id">[] : [];
  const late = n.state.pending.filter((id) => id !== run && started - runTime(id) > CARRY_MS);
  s.expiredCases = late.reduce((sum, id) => sum + stored(id).length, 0);
  n.state = { ...n.state, pending: n.state.pending.filter((id) => !late.includes(id)) };
  const waiting = n.state.pending.filter((id) => id !== run).flatMap(stored);
  // The session went on since then, and the rules may have changed.
  const carried = waiting.filter((c) => allowed(c.episode.session));
  s.withdrawnCases = waiting.length - carried.length;
  const old = new Set(carried.map((c) => c.episode.calls[0]));
  const all = rank([...promising, ...carried].map((c) => c.episode) as Episode[]);
  const bundle = build(all, knowledge, commits, config);
  s.selected = bundle.cases.length;
  s.carried = bundle.cases.filter((c) => old.has(c.episode.calls[0])).length;
  s.rejectedByCleaning = bundle.rejected + unclean; s.overBudget = bundle.overBudget;
  s.leftOut = all.length - bundle.cases.length - bundle.rejected;
  write(join(raw, "input.txt"), bundle.text);

  at("analysis");
  if (options.analysis && !bundle.cases.length) { s.status = "analysis_skipped"; s.reason = "no_cases"; n.state = { ...n.state, pending: [] }; return bundle; }
  const answer = consult(config, s, options.analysis, () => {
    s.model = config.claude.model; s.effort = config.claude.effort;
    return analyse(config.claude, bundle.text);
  });
  if (!answer) return bundle;
  write(join(raw, "answer.json"), JSON.stringify(answer.value));
  at("validate");
  const checked = validate(answer.value, bundle, knowledge, n.state.proposals, config.limits.proposals);
  judged(s, checked); keep(part, checked);
  n.state = { ...n.state, pending: [], proposals: [...n.state.proposals, ...part.proposals.map((p) => ({ run, ...remember(p) }))] };
  return bundle;
}

function checkPages(n: Night, limits: NonNullable<Config["pages"]>, s: PagesSummary, part: Part & { groups: Group[] }, at: (stage: string) => void) {
  const { config, options, raw, run, started } = n;
  at("knowledge");
  const knowledge = n.knowledge();
  const pages = readPages(knowledge);
  const { covered, total } = current(n.state.pages ?? {}, pages);
  s.known = pages.size; s.links = total; s.coveredBefore = s.coveredAfter = coveredLinks(covered, pages);
  at("bundle");
  const changed = knowledge.commits(started - limits.changedDays * 864e5, started).flatMap((c) => c.paths);
  const given = options.groups?.map((paths) => {
    if (paths.some((p) => !pages.has(p))) throw new Error("a given page is not allowed or does not exist");
    return { queue: "given" as const, paths };
  });
  const bundle = bundlePages(given ?? choose(pages, changed, covered), pages, config, limits);
  part.groups = bundle.cases;
  s.groups = bundle.cases.length; s.pages = bundle.sources.length; s.withheld = bundle.withheld; s.cut = bundle.cut;
  s.byQueue = bundle.cases.reduce((sum, g) => ({ ...sum, [g.queue]: (sum[g.queue] ?? 0) + 1 }), {} as Record<string, number>);
  write(join(raw, "pages-input.txt"), bundle.text);

  at("analysis");
  if (options.analysis && !bundle.cases.length) { s.status = "analysis_skipped"; s.reason = "no_groups"; return; }
  const answer = consult(config, s, options.analysis, () => analyse(config.claude, bundle.text, "pages", limits.timeoutSeconds));
  if (!answer) return;
  write(join(raw, "pages-answer.json"), JSON.stringify(answer.value));
  at("validate");
  const checked = validate(answer.value, bundle, knowledge, n.state.proposals, limits.proposals, PAGE_SCHEMA);
  judged(s, checked); keep(part, checked);
  // A group without a verdict comes back another night.
  const seen = bundle.cases.filter((g) => checked.verdicts.some((v: Verdict) => v.case === g.id));
  const pagesNow = { ...covered, ...covers(seen, pages, run) };
  s.coveredAfter = coveredLinks(pagesNow, pages);
  n.state = { ...n.state, pages: pagesNow, proposals: [...n.state.proposals, ...part.proposals.map((p) => ({ run, ...remember(p) }))] };
}

export function night(config: Config, options: Options): Summary {
  const started = options.now ?? Date.now(), clock = Date.now();
  const run = new Date(started).toISOString().replace(/[-:]|\.\d+/g, "");
  const root = directory(config.stateDir);
  directory(join(root, "reports"));
  const raw = directory(join(root, "raw", run));
  const summary: Summary = { run, scheduled: options.scheduled, started: new Date(started).toLocaleString("sv-SE", { timeZone: "Asia/Jerusalem" }), seconds: 0, status: "failed" };
  const found: Part = { proposals: [], verdicts: [] }, scanned: Part & { groups: Group[] } = { proposals: [], verdicts: [], groups: [] };
  let bundle: Bundle | undefined, stage = "state";
  /** One part may fail without the other. The message can quote private input, so only the place and the kind are kept. */
  const attempt = (s: Summary | PagesSummary, part: Part, file: string, body: (at: (name: string) => void) => void) => {
    const from = Date.now();
    stage = "state";
    try { body((name) => { stage = name; }); }
    catch (error) {
      part.proposals = []; part.verdicts = [];
      s.status = "failed"; s.reason = `${stage}:${(error as Error)?.name ?? "unknown"}`;
      write(join(raw, file), String((error as Error)?.stack ?? error));
    }
    s.seconds = Math.round((Date.now() - from) / 1000);
  };
  let opened: Knowledge | undefined, n: Night | undefined;
  attempt(summary, found, "error.txt", () => {
    summary.expiredRuns = expire(root, config.limits.rawDays, started);
    n = { config, options, root, raw, run, started, state: load(root), knowledge: () => opened ??= new Knowledge(config.knowledge, options.fetch ?? true) };
  });
  if (n) {
    const context = n;
    if (options.only === "pages") { summary.status = "analysis_skipped"; summary.reason = "not_requested"; }
    else attempt(summary, found, "error.txt", (at) => { bundle = searches(context, summary, found, at); });
    if (config.pages && options.only !== "searches") {
      const s: PagesSummary = summary.pages = { status: "failed", seconds: 0 };
      attempt(s, scanned, "pages-error.txt", (at) => checkPages(context, config.pages!, s, scanned, at));
    }
  }
  summary.seconds = Math.round((Date.now() - clock) / 1000);
  write(join(root, "reports", `${run}.json`), JSON.stringify({ summary, proposals: found.proposals, pageProposals: scanned.proposals }, null, 1));
  write(join(root, "reports", `${run}.md`), markdown(summary, found, bundle, scanned));
  // The report comes first: a proposal that is remembered but was never shown would be lost.
  if (n) save(root, n.state);
  return summary;
}

const runTime = (id: string) => Date.parse(id.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (flag: string) => args.find((a) => a.startsWith(flag + "="))?.slice(flag.length + 1);
  const known = /^--(?:config=.+|first-days=\d+|state-dir=.+|no-analysis|scheduled|only=(?:searches|pages)|groups=.+)$/;
  const path = value("--config");
  if (!path || args.some((a) => !known.test(a)) || value("--groups") && value("--only") !== "pages") {
    console.error("usage: knowledge-sleep --config=FILE [--no-analysis] [--scheduled] [--first-days=N] [--state-dir=DIR] [--only=searches|pages] [--only=pages --groups=FILE]");
    process.exit(2);
  }
  process.umask(0o077);
  const config = loadConfig(path);
  if (value("--state-dir")) config.stateDir = value("--state-dir")!;
  const summary = night(config, {
    analysis: !args.includes("--no-analysis"), scheduled: args.includes("--scheduled"), firstDays: Number(value("--first-days") ?? 7),
    only: value("--only") as Options["only"], groups: value("--groups") ? JSON.parse(readFileSync(value("--groups")!, "utf8")) : undefined,
  });
  console.log(JSON.stringify(summary));
  const bad = (s?: Summary | PagesSummary) => s && (s.status === "failed" || s.status === "analysis_failed" || s.sessionSaved);
  process.exit(bad(summary) || bad(summary.pages) ? 1 : 0);
}
