/** One night: collect, choose, analyse, check, report. Standard output holds numbers only. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { build, type Bundle, type Case } from "./bundle";
import { analyse, checkAccount, quota, wasSaved } from "./claude";
import { collect } from "./collect";
import { loadConfig, type Config } from "./config";
import { cleanEpisode, rank, type Episode } from "./episodes";
import { Knowledge } from "./knowledge";
import { markdown, type Summary } from "./report";
import { directory, expire, load, save, write } from "./state";
import { validate, type Proposal, type Verdict } from "./validate";

/** Selected cases of a night without analysis get another chance for this long. */
const CARRY_MS = 3 * 864e5;

export function night(config: Config, options: { analysis: boolean; scheduled: boolean; firstDays: number; now?: number; fetch?: boolean }): Summary {
  const started = options.now ?? Date.now();
  const clock = Date.now();
  const run = new Date(started).toISOString().replace(/[-:]|\.\d+/g, "");
  const root = directory(config.stateDir);
  directory(join(root, "reports"));
  const raw = directory(join(root, "raw", run));
  const summary: Summary = { run, scheduled: options.scheduled, started: new Date(started).toLocaleString("sv-SE", { timeZone: "Asia/Jerusalem" }), seconds: 0, status: "failed" };
  let proposals: Proposal[] = [], verdicts: Verdict[] = [], bundle: Bundle | undefined, stage = "state";
  try {
    summary.expiredRuns = expire(root, config.limits.rawDays, started);
    let state = load(root);
    const since = state.cursor ?? started - options.firstDays * 864e5;

    stage = "collect";
    const { episodes, counts, next, allowed } = collect(config, state, started, options.firstDays);
    summary.collected = counts;
    let unclean = 0;
    const ranked = rank(episodes.flatMap((e) => { try { return [cleanEpisode(e)]; } catch { unclean++; return []; } }));
    const promising = ranked.filter((r) => r.score > 0);
    summary.withoutSignal = ranked.length - promising.length;
    // Cases reach the disk before the cursor moves. A crash between the two repeats the collection and loses nothing.
    write(join(raw, "cases.json"), JSON.stringify(promising));
    state = { ...next, pending: [...state.pending, run] };
    save(root, state);

    stage = "knowledge";
    const knowledge = new Knowledge(config.knowledge, options.fetch ?? true);
    summary.revision = knowledge.revision; summary.revisionFresh = knowledge.fetched;
    const commits = knowledge.commits(since, started);
    summary.commits = commits.length;
    summary.undatedPages = knowledge.undated(raw)?.length ?? null;

    stage = "bundle";
    const stored = (id: string) => existsSync(join(root, "raw", id, "cases.json")) ? JSON.parse(readFileSync(join(root, "raw", id, "cases.json"), "utf8")) as Omit<Case, "id">[] : [];
    const late = state.pending.filter((id) => id !== run && started - runTime(id) > CARRY_MS);
    summary.expiredCases = late.reduce((n, id) => n + stored(id).length, 0);
    state = { ...state, pending: state.pending.filter((id) => !late.includes(id)) };
    const waiting = state.pending.filter((id) => id !== run).flatMap(stored);
    // The session went on since then, and the rules may have changed.
    const carried = waiting.filter((c) => allowed(c.episode.session));
    summary.withdrawnCases = waiting.length - carried.length;
    const old = new Set(carried.map((c) => c.episode.calls[0]));
    const scores = new Map([...promising, ...carried].map((c) => [c.episode, c]));
    const all = rank([...scores.keys()] as Episode[]);
    bundle = build(all, knowledge, commits, config);
    summary.selected = bundle.cases.length;
    summary.carried = bundle.cases.filter((c) => old.has(c.episode.calls[0])).length;
    summary.rejectedByCleaning = bundle.rejected + unclean; summary.overBudget = bundle.overBudget;
    summary.leftOut = all.length - bundle.cases.length - bundle.rejected;
    write(join(raw, "input.txt"), bundle.text);

    stage = "analysis";
    const skip = (reason: string) => { summary.status = "analysis_skipped"; summary.reason = reason; };
    if (!options.analysis) skip("disabled");
    else if (!bundle.cases.length) { skip("no_cases"); state = { ...state, pending: [] }; }
    else {
      const account = checkAccount(config.claude);
      summary.quotaBefore = account ? undefined : quota(config.claude);
      if (account) skip(account);
      else if (!summary.quotaBefore!.ok) skip("quota_unreadable");
      else if (summary.quotaBefore!.free < config.claude.minFreePercent) skip("low_quota");
      else {
        summary.model = config.claude.model; summary.effort = config.claude.effort;
        const answer = analyse(config.claude, bundle.text);
        summary.quotaAfter = quota(config.claude);
        summary.sessionSaved = wasSaved(config.sessions.claude, answer.session);
        if (!answer.ok) { summary.status = "analysis_failed"; summary.reason = answer.reason; }
        else {
          summary.tokens = { input: answer.input, output: answer.output };
          write(join(raw, "answer.json"), JSON.stringify(answer.value));
          stage = "validate";
          const checked = validate(answer.value, bundle, knowledge, state.proposals, config.limits.proposals);
          proposals = checked.accepted; verdicts = checked.verdicts;
          summary.proposed = checked.proposed; summary.shown = proposals.length; summary.rejectedProposals = checked.rejected; summary.unjudged = checked.unjudged;
          summary.verdicts = Object.fromEntries([...new Set(verdicts.map((v) => v.verdict))].map((k) => [k, verdicts.filter((v) => v.verdict === k).length]));
          summary.status = "complete";
          state = { ...state, pending: [], proposals: [...state.proposals, ...proposals.map((p) => ({ run, target: p.target, category: p.category, text: p.problem + " " + p.change }))] };
        }
      }
    }
    summary.seconds = Math.round((Date.now() - clock) / 1000);
    stage = "report";
    write(join(root, "reports", `${run}.json`), JSON.stringify({ summary, proposals }, null, 1));
    write(join(root, "reports", `${run}.md`), markdown(summary, proposals, verdicts, bundle));
    save(root, state);
  } catch (error) {
    // The message can quote private input, so only the place and the kind of the failure are kept.
    summary.status = "failed"; summary.reason = `${stage}:${(error as Error)?.name ?? "unknown"}`; summary.seconds = Math.round((Date.now() - clock) / 1000);
    write(join(raw, "error.txt"), String((error as Error)?.stack ?? error));
    write(join(root, "reports", `${run}.json`), JSON.stringify({ summary, proposals: [] }, null, 1));
    write(join(root, "reports", `${run}.md`), markdown(summary, [], []));
  }
  return summary;
}

const runTime = (id: string) => Date.parse(id.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (flag: string) => args.find((a) => a.startsWith(flag + "="))?.slice(flag.length + 1);
  const known = /^--(?:config=.+|first-days=\d+|state-dir=.+|no-analysis|scheduled)$/;
  const path = value("--config");
  if (!path || args.some((a) => !known.test(a))) {
    console.error("usage: knowledge-sleep --config=FILE [--no-analysis] [--scheduled] [--first-days=N] [--state-dir=DIR]");
    process.exit(2);
  }
  process.umask(0o077);
  const config = loadConfig(path);
  if (value("--state-dir")) config.stateDir = value("--state-dir")!;
  const summary = night(config, { analysis: !args.includes("--no-analysis"), scheduled: args.includes("--scheduled"), firstDays: Number(value("--first-days") ?? 7) });
  console.log(JSON.stringify(summary));
  process.exit(summary.status === "failed" || summary.status === "analysis_failed" || summary.sessionSaved ? 1 : 0);
}
