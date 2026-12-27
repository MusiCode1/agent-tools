/** Reads every source. The month is complete only when all of them answered, so one that fails stops the update. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config, DbSource, T3Source } from "../config";
import type { Range } from "../hours/core";
import { run } from "../shell";
import { type DbRow, fromDb, fromT3, type Message, type T3Row } from "./core";

/** The last line of every reader says how many lines came before it, so an answer that was cut is not taken as a quiet month. */
export function lines(out: string): Record<string, unknown>[] {
  const all = out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>), last = all.pop();
  if (last?.done !== all.length) throw new Error("the answer was cut");
  return all;
}
const text = (v: unknown) => (typeof v === "string" ? v : "");
const moment = (v: unknown) => { const at = typeof v === "number" ? v : Date.parse(text(v)); if (!Number.isFinite(at)) throw new Error("a message has no time"); return at; };
const id = (v: unknown) => { if (typeof v !== "string" && typeof v !== "number") throw new Error("a message has no id"); return String(v); };

const t3Row = (r: Record<string, unknown>): T3Row => ({
  id: id(r.id), thread: id(r.thread), at: moment(r.at), title: text(r.title), project: text(r.project), text: text(r.text),
  createdBy: text(r.createdBy), origin: text(r.origin), automatic: r.automatic === true,
});
const dbRow = (r: Record<string, unknown>): DbRow => ({
  id: id(r.id), session: id(r.session), at: moment(r.at), machine: text(r.machine), cli: text(r.cli), title: text(r.title), project: text(r.project), text: text(r.text),
  subagent: Boolean(r.subagent), meta: Boolean(r.meta),
});

async function readT3(s: T3Source, r: Range): Promise<T3Row[]> {
  const window = `SINCE, UNTIL = ${JSON.stringify(new Date(r.from).toISOString())}, ${JSON.stringify(new Date(r.to).toISOString())}\n`;
  return lines(await run(s.command, window + readFileSync(join(import.meta.dir, "t3-read.py"), "utf8"))).map(t3Row);
}
async function readDb(s: DbSource, r: Range): Promise<DbRow[]> {
  const reader = [process.execPath, join(import.meta.dir, "db-read.ts"), String(r.from), String(r.to)];
  return lines(await run(s.envFile ? ["bash", "-c", 'set -ae; . "$0"; exec "$@"', s.envFile, ...reader] : reader)).map(dbRow);
}

export async function collect(config: Pick<Config, "sources" | "automated">, range: Range): Promise<Message[]> {
  const failed: string[] = [];
  const attempt = async <T>(name: string, work: Promise<T>) => { try { return await work; } catch (e) { failed.push(`${name}: ${(e as Error).message}`); return null; } };
  const answers = await Promise.all(config.sources.map(async (s) => s.kind === "t3"
    ? { kind: s.kind, machine: s.machine, rows: await attempt(`T3 ${s.machine}`, readT3(s, range)) }
    : { kind: s.kind, machines: s.machines, rows: await attempt(s.name, readDb(s, range)) }));
  if (failed.length) throw new Error(`Nothing was changed, because a source did not answer.\n  ${failed.join("\n  ")}`);
  const texts = answers.flatMap((a) => (a.kind === "t3" ? a.rows!.map((r) => r.text) : []));
  const t3 = answers.flatMap((a) => (a.kind === "t3" ? fromT3(a.rows!, a.machine, config.automated) : []));
  const others = answers.flatMap((a) => (a.kind === "t3" ? [] : fromDb(a.rows!, texts, t3, a.machines, config.automated)));
  return [...t3, ...others].sort((a, b) => a.at - b.at);
}
