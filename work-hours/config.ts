/** Reads the private settings once, and turns them into typed values. Nothing in this tool knows an employer, a person or a sheet. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Goal } from "./contract";
import type { Range, Rule } from "./hours/core";
import type { Automated } from "./messages/core";
import type { Masking } from "./screening/core";
import type { Columns } from "./sheet/core";
import { type Clock, clock } from "./time";

export type T3Source = { kind: "t3"; machine: string; command: string[] };
export type DbSource = { kind: "sessions-db"; name: string; envFile: string | null; machines: Record<string, string> };
export type Config = {
  timeZone: string; dayStartHour: number; clock: Clock; gapMinutes: number; minRowMinutes: number; rate: number; currency: string; goals: Goal[];
  state: string; sources: (T3Source | DbSource)[]; automated: Automated; rules: Rule[]; projects: Record<string, string>; notes: string[];
  sheet: { account: string; id: string; range: string; firstRow: number; columns: Columns; coverage: Range[]; reportedUntil: number | null } | null;
  screening: { keyFile: string; maxUsd: number; localCut: number; cut: number; max: number; work: string; masking: Masking } | null;
  port: number;
};

export const CONFIG = process.env.WORK_HOURS_CONFIG ?? join(homedir(), ".config/work-hours/config.json");
const home = (path: string) => path.replace(/^~(?=\/|$)/, homedir());

/** One field, with its place in the file for the error message. */
class Field {
  constructor(readonly value: unknown, readonly path: string) {}
  private fail(want: string): never { throw new Error(`Settings: ${this.path} must be ${want}`); }
  get missing() { return this.value === undefined || this.value === null; }
  object(known: string[]) {
    if (typeof this.value !== "object" || this.value === null || Array.isArray(this.value)) this.fail("an object");
    const extra = Object.keys(this.value).find((k) => !known.includes(k));
    if (extra) throw new Error(`Settings: ${this.path}.${extra} is unknown`); // A misspelled rule would silently change the hours.
    const o = this.value as Record<string, unknown>;
    return (key: string) => new Field(o[key], `${this.path}.${key}`);
  }
  string(): string { return typeof this.value === "string" && this.value !== "" ? this.value : this.fail("a text"); }
  number(min: number, max: number): number { return typeof this.value === "number" && this.value >= min && this.value <= max ? this.value : this.fail(`a number from ${min} to ${max}`); }
  list(): Field[] { return Array.isArray(this.value) ? this.value.map((v, i) => new Field(v, `${this.path}[${i}]`)) : this.missing ? [] : this.fail("a list"); }
  strings() { return this.list().map((f) => f.string()); }
  map(): Record<string, string> {
    if (this.missing) return {};
    if (typeof this.value !== "object" || Array.isArray(this.value)) this.fail("an object");
    return Object.fromEntries(Object.entries(this.value as object).map(([k, v]) => [k, new Field(v, `${this.path}.${k}`).string()]));
  }
  pattern(): RegExp { const s = this.string(); try { return new RegExp(s, "iu"); } catch { return this.fail("a regular expression"); } }
  at(c: Clock): number { const s = this.string(); try { return c.at(s); } catch { return this.fail("a local time such as 2026-01-31T09:30"); } }
  optional<T>(read: (f: Field) => T): T | undefined { return this.missing ? undefined : read(this); }
}

export function parseConfig(value: unknown): Config {
  const f = new Field(value, "config").object(["timeZone", "dayStartHour", "gapMinutes", "minRowMinutes", "rate", "currency", "goals", "state", "sources",
    "automated", "rules", "projects", "notes", "sheet", "screening", "port", "guard"]);
  const timeZone = f("timeZone").string(), dayStartHour = f("dayStartHour").number(0, 12), c = clock(timeZone, dayStartHour);
  const range = (r: Field) => { const x = r.object(["from", "to"]); return { from: x("from").at(c), to: x("to").at(c) }; };
  const automated = f("automated").optional((x) => x.object(["prefixes", "patterns"]));
  return {
    timeZone, dayStartHour, clock: c, gapMinutes: f("gapMinutes").number(1, 240), minRowMinutes: f("minRowMinutes").number(0, 600),
    rate: f("rate").number(0, 100_000), currency: f("currency").string(),
    goals: f("goals").list().map((g) => { const x = g.object(["hours", "label"]); return { hours: x("hours").number(1, 744), label: x("label").optional((l) => l.string()) ?? "" }; })
      .sort((a, b) => a.hours - b.hours),
    state: home(f("state").string()), port: f("port").number(1, 65_535), projects: f("projects").map(), notes: f("notes").strings(),
    automated: { prefixes: automated?.("prefixes").strings() ?? [], patterns: automated?.("patterns").list().map((p) => p.pattern()) ?? [] },
    sources: f("sources").list().map((s) => {
      const kind = (s.value as { kind?: unknown } | null)?.kind;
      if (kind === "t3") { const x = s.object(["kind", "machine", "command"]); return { kind, machine: x("machine").string(), command: x("command").strings() }; }
      if (kind !== "sessions-db") throw new Error(`Settings: ${s.path}.kind must be t3 or sessions-db`);
      const x = s.object(["kind", "name", "envFile", "machines"]);
      return { kind, name: x("name").string(), envFile: x("envFile").optional((e) => home(e.string())) ?? null, machines: x("machines").map() };
    }),
    rules: f("rules").list().map((r) => {
      const x = r.object(["machine", "project", "thread", "source", "from", "to", "as", "label", "reason", "hide", "why"]), as = x("as").string();
      if (as !== "work" && as !== "other" && as !== "ask" && as !== "ignore") throw new Error(`Settings: ${r.path}.as must be work, other, ask or ignore`);
      return {
        as, machine: x("machine").optional((v) => v.string()), project: x("project").optional((v) => v.string()), source: x("source").optional((v) => v.string()),
        thread: x("thread").optional((v) => v.strings()), from: x("from").optional((v) => v.at(c)), to: x("to").optional((v) => v.at(c)),
        label: x("label").optional((v) => v.string()), reason: x("reason").optional((v) => v.string()), hide: x("hide").value === true,
      };
    }),
    sheet: f("sheet").optional((s) => {
      const x = s.object(["account", "id", "range", "firstRow", "columns", "coverage", "reportedUntil"]);
      const col = x("columns").object(["startDate", "startTime", "endDate", "endTime", "notes"]), n = (k: string) => col(k).number(0, 50);
      return {
        account: x("account").string(), id: x("id").string(), range: x("range").string(), firstRow: x("firstRow").number(1, 1e6),
        columns: { startDate: n("startDate"), startTime: n("startTime"), endDate: n("endDate"), endTime: n("endTime"), notes: col("notes").list().map((v) => v.number(0, 50)) },
        coverage: x("coverage").list().map(range), reportedUntil: x("reportedUntil").optional((v) => v.at(c)) ?? null,
      };
    }) ?? null,
    screening: f("screening").optional((s) => {
      const x = s.object(["keyFile", "maxUsd", "localCut", "cut", "max", "work", "names", "replace", "sensitive", "skipProjects"]);
      return {
        keyFile: home(x("keyFile").string()), maxUsd: x("maxUsd").number(0, 5), localCut: x("localCut").number(0, 1), cut: x("cut").number(0, 1), max: x("max").number(1, 50),
        work: x("work").string(),
        masking: {
          names: x("names").strings(), sensitive: x("sensitive").list().map((p) => p.pattern()), skipProjects: x("skipProjects").strings(),
          replace: x("replace").list().map((r) => { const y = r.object(["pattern", "with"]); return { pattern: new RegExp(y("pattern").pattern().source, "giu"), with: y("with").string() }; }),
        },
      };
    }) ?? null,
  };
}

export function readConfig(path = CONFIG): Config {
  let text;
  try { text = readFileSync(path, "utf8"); } catch { throw new Error(`No settings at ${path}. Start from config.example.json.`); }
  return parseConfig(JSON.parse(text));
}
