/** Runs the real commands for an invented worker, whose settings have nothing in common with the example or with each other's machines. */
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "work-hours-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const program = (name: string, body: string) => { writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`); chmodSync(join(dir, name), 0o700); return join(dir, name); };

// New York, where the clock moves forward on 2026-03-08 at 02:00. Work starts before it and ends after it.
const message = (id: string, at: string, thread: string, project: string, text: string) => ({ id, at, thread, project, title: `Title of ${thread}`, text, createdBy: "user", origin: "web" });
const messages = [
  message("1", "2026-03-08T06:30:00.000Z", "harbor", "cranes", "check the crane"), message("2", "2026-03-08T06:45:00.000Z", "novel", "writing", "my secret chapter"),
  message("3", "2026-03-08T07:00:00.000Z", "harbor", "cranes", "and the winch"), message("4", "2026-03-08T07:15:00.000Z", "harbor", "cranes", "done"),
  message("5", "2026-03-10T14:00:00.000Z", "harbor", "cranes", "already reported"), message("6", "2026-03-10T14:20:00.000Z", "harbor", "cranes", "already reported"),
  message("7", "2026-03-12T14:00:00.000Z", "mixed", "misc", "is this work"), message("8", "2026-03-12T14:30:00.000Z", "mixed", "misc", "and this"),
];
writeFileSync(join(dir, "answer"), [...messages, { done: messages.length }].map((m) => JSON.stringify(m)).join("\n"));
program("gog", `echo '{"values":[["","9:55 AM","10/03/2026","10:25 AM","10/03/2026","crane 7"],["","9:00","11/03/2026","","",""]]}'`);
const config = join(dir, "config.json");
const settings = (source: string) => writeFileSync(config, JSON.stringify({
  timeZone: "America/New_York", dayStartHour: 0, gapMinutes: 30, minRowMinutes: 20, rate: 1200, currency: "¥", goals: [], state: join(dir, "state"), port: 47999,
  sources: [{ kind: "t3", machine: "dock", command: [source] }], projects: { cranes: "Harbor cranes" },
  rules: [{ thread: ["mixed"], as: "ask", label: "Unclear" }, { project: "cranes", as: "work" }],
  sheet: { account: "me", id: "sheet", range: "A5:F9", firstRow: 5, columns: { startTime: 1, startDate: 2, endTime: 3, endDate: 4, notes: [5] } },
}));
const run = (...args: string[]) => {
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "main.ts"), ...args], { env: { ...process.env, WORK_HOURS_CONFIG: config, PATH: `${dir}:${process.env.PATH}` } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};
const file = (name: string) => join(dir, "state/2026-03", name);

test("a month of another worker, from the sources to the rows", () => {
  settings(program("dock", `cat >/dev/null; cat ${join(dir, "answer")}`));
  expect(run("update", "--month", "2026-03")).toMatchObject({ code: 0, err: "", out: "2026-03: 8 messages, 1 rows in the sheet\n" });
  const { out } = run("rows");
  // 45 minutes, of which three messages of four are work, across the clock change.
  expect(out).toContain("2026-03-08  01:30:00 - 03:03:45  0:33:45  Harbor cranes");
  expect(out).toContain("0:30:00 in the sheet + 0:33:45 to add = 1:03:45  (¥1275)");
  expect(out).toContain("without a usable end: 6");
  expect(out).toContain("1 conversations wait");
  expect(readFileSync(file("data.json"), "utf8")).not.toContain("secret chapter");
  expect(statSync(file("data.json")).mode & 0o777).toBe(0o600);
});
test("the user's answer adds its time", () => {
  writeFileSync(file("decisions.json"), JSON.stringify({ decisions: { mixed: { choice: "work", at: "" } }, log: [] }));
  expect(run("rows").out).toContain("2026-03-12  10:00:00 - 10:30:00  0:30:00  Unclear");
});
test("a source that fails leaves the saved month as it was", () => {
  const before = readFileSync(file("data.json"), "utf8");
  settings(program("dock", "echo gone >&2; exit 1"));
  const { code, err } = run("update", "--month", "2026-03");
  expect(code).toBe(1);
  expect(err).toContain("T3 dock: gone");
  expect(readFileSync(file("data.json"), "utf8")).toBe(before);
});
test("a wrong command or month is refused", () => {
  expect(run("send").code).toBe(1);
  expect(run("rows", "--month", "2026-13").code).toBe(1);
  expect(run("review").err).toContain("no screening");
});
