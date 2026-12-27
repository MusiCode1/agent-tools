#!/usr/bin/env bun
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type Config, readConfig } from "./config";
import type { PageData } from "./contract";
import { ask, decisionsOf, prepare, refresh, type Screened } from "./month";
import { answersOf, sumUp } from "./review/core";
import { serve } from "./review/server";
import { gate, type Review, type Snippet } from "./screening/core";
import { openStore } from "./store";
import { DAY, HOUR } from "./time";

const HELP = `work-hours update [--month 2026-01]   read all sources and the sheet, and prepare the month
work-hours rows                       print the rows to add. Nothing is written to the sheet
work-hours review                     print the masked texts that wait to be read before a decision model may see them
work-hours review approve <id>... [--label text] [--reason text]
work-hours review hold <id>...        never send these texts
work-hours serve                      the page, on this machine only

Without --month: update works on this month, and the others on the last month that was prepared.`;

const months = (config: Config) => (existsSync(config.state) ? readdirSync(config.state) : [])
  .filter((d) => /^\d{4}-\d\d$/.test(d) && existsSync(join(config.state, d, "data.json"))).sort();
const lastMonth = (config: Config) => { const m = months(config).at(-1); if (!m) throw new Error("No month was prepared yet. Run: work-hours update"); return m; };

const two = (n: number) => String(n).padStart(2, "0");
const length = (ms: number) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 3600)}:${two(Math.floor(s % 3600 / 60))}:${two(s % 60)}`; };

function printRows(config: Config, month: string, data: PageData): void {
  const store = openStore(config.state, month), answers = answersOf(data, decisionsOf(store)), { clock } = config;
  const local = (at: number) => new Date(clock.wall(at)).toISOString();
  const sum = sumUp(data, answers, clock, { gapMinutes: config.gapMinutes, padMinutes: 0, days: { from: clock.day(data.from), to: clock.day(data.to) } });
  for (const r of sum.proposal.rows) {
    console.log(`${new Date(r.day * DAY).toISOString().slice(0, 10)}  ${local(r.start).slice(11, 19)} - ${local(r.end).slice(11, 19)}  ${length(r.end - r.start)}  ${r.labels.map((l) => data.labels[l]).join(", ")}${r.overlaps ? "  (overlaps a row of the sheet)" : ""}`);
  }
  console.log(`\n${length(sum.recorded)} in the sheet + ${length(sum.proposed)} to add = ${length(sum.recorded + sum.proposed)}  (${data.currency}${((sum.recorded + sum.proposed) / HOUR * data.rate).toFixed(0)})`);
  if (sum.proposal.short) console.log(`${length(sum.proposal.short)} on short days is not counted`);
  if (data.openRows.length) console.log(`Rows of the sheet without a usable end: ${data.openRows.join(", ")}`);
  const open = data.questions.filter((q) => !answers.has(q.key));
  if (open.length) console.log(`${open.length} conversations wait for an answer on the page, and are not counted`);
}

function report({ sent, cost, waiting, data }: Screened): void {
  console.log(`${sent} texts were sent to the decision model ($${cost.toFixed(4)}). ${data.questions.length} questions on the page.`);
  if (waiting.length) console.log(`${waiting.length} masked texts wait to be read: work-hours review`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { month: { type: "string" }, label: { type: "string" }, reason: { type: "string" }, help: { type: "boolean", short: "h" } } });
  const [command, action, ...ids] = positionals;
  if (values.help || !command) return console.log(HELP);
  const config = readConfig();
  if (values.month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(values.month)) throw new Error("--month must be like 2026-01");

  if (command === "update") {
    const now = Date.now(), month = values.month ?? new Date(config.clock.wall(now)).toISOString().slice(0, 7);
    const data = await refresh(config, month, now);
    console.log(`${month}: ${data.messages.length} messages, ${data.rows.length} rows in the sheet`);
    if (!config.screening) return;
    try { prepare(config, month, config.screening); report(await ask(config, month, config.screening)); }
    catch (e) { throw new Error(`The hours are up to date, but new conversations were not screened: ${(e as Error).message}`); }
    return;
  }
  if (command === "serve") return serve(config, () => values.month ?? lastMonth(config));

  const month = values.month ?? lastMonth(config), store = openStore(config.state, month);
  if (command === "rows") {
    const data = store.read<PageData | null>("data", null);
    if (!data) throw new Error(`${month} was not prepared yet`);
    return printRows(config, month, data);
  }
  if (command === "review") {
    if (!config.screening) throw new Error("The settings have no screening");
    const snippets = store.read<Snippet[]>("snippets", []), reviews = store.read<Record<string, Review>>("reviews", {});
    if (!action) { for (const s of gate(snippets, reviews).waiting) console.log(`${s.thread}\n${s.text}\n`); return; }
    if ((action !== "approve" && action !== "hold") || !ids.length) throw new Error("Use: review, review approve <id>... or review hold <id>...");
    if (ids.length > 1 && (values.label || values.reason)) throw new Error("--label and --reason describe one conversation");
    for (const id of ids) {
      const found = snippets.filter((s) => s.thread.startsWith(id));
      if (found.length !== 1) throw new Error(`${id} matches ${found.length} waiting conversations, so nothing was saved`);
      const { thread, hash } = found[0]!;
      reviews[thread] = { hash, send: action === "approve", label: values.label ?? reviews[thread]?.label, reason: values.reason ?? reviews[thread]?.reason };
    }
    store.write("reviews", reviews);
    return report(await ask(config, month, config.screening));
  }
  throw new Error(`Unknown command: ${command}\n\n${HELP}`);
}

main().catch((e) => { console.error((e as Error).message); process.exitCode = 1; });
