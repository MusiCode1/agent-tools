import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finder, privateTerms } from "./core";

const EXAMPLE = { projects: { "bakery-site": "Bakery" }, rules: [{ as: "work", thread: ["0"] }], rate: 1 };
const SETTINGS = { projects: { "secret-shop": "Harbor Books" }, rules: [{ as: "work", thread: ["d34db33f"] }], rate: 77, guard: { allow: ["Harbor Books"], terms: ["Rivka"] } };
const find = finder(privateTerms(SETTINGS, EXAMPLE, [{ token: "USER", aliases: ["נועה"] }]));

describe("finder", () => {
  test.each([["a map key", "see Secret-Shop"], ["a value", "id d34db33f"], ["an added word", "for rivka."], ["the registry", "שלח לנועה"]])("finds %s", (_n, text) => expect(find("a.ts", text)).toHaveLength(1));
  test.each([["what the example has", "bakery-site work"], ["what was allowed", "Harbor Books"], ["part of a longer word", "secret-shopping נועהלה"]])("ignores %s", (_n, text) => expect(find("a.ts", text)).toEqual([]));
  test("names the line and the kind, never the value", () => {
    const found = find("a.ts", "one\ntwo rivka");
    expect(found).toEqual([{ path: "a.ts", line: 2, kind: "config.guard.terms" }]);
    expect(JSON.stringify(found)).not.toMatch(/rivka/i);
  });
  test("a file name is checked too", () => expect(find("rivka.ts", "")).toHaveLength(1));
  test("an empty list is an error, not a pass", () => expect(() => finder([])).toThrow());
});

describe("in a repository", () => {
  const root = mkdtempSync(join(tmpdir(), "work-hours-guard-")), repo = join(root, "repo"), settings = join(root, "config.json");
  afterAll(() => rmSync(root, { recursive: true }));
  const env = { PATH: process.env.PATH!, HOME: root, WORK_HOURS_CONFIG: settings, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", ...args], { cwd: repo, env }); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString().trim(); };
  const guard = (mode: string, stdin = "", extra = {}) => {
    const r = Bun.spawnSync([process.execPath, "work-hours/private-guard/main.ts", mode], { cwd: repo, env: { ...env, ...extra }, stdin: Buffer.from(stdin) });
    return { code: r.exitCode, out: r.stderr.toString() };
  };
  const write = (name: string, text: string) => writeFileSync(join(repo, name), text);
  mkdirSync(repo); git("init", "-q", "-b", "main");
  for (const f of ["private-guard/main.ts", "private-guard/core.ts", "config.ts", "time.ts", "contract.ts"]) cpSync(join(import.meta.dir, "..", f), join(repo, "work-hours", f), { recursive: true });
  write("work-hours/config.example.json", JSON.stringify(EXAMPLE)); writeFileSync(settings, JSON.stringify(SETTINGS));
  git("add", "."); git("commit", "-qm", "start");
  const push = () => guard("push", `refs/heads/main ${git("rev-parse", "HEAD")} refs/heads/main ${"0".repeat(40)}\n`);

  test("a clean state passes everywhere", () => expect([guard("staged").code, guard("tree").code, push().code]).toEqual([0, 0, 0]));
  test("the index is checked, not the file on the disk", () => {
    write("work-hours/a.ts", "// rivka"); git("add", "work-hours/a.ts"); write("work-hours/a.ts", "// fine");
    expect(guard("staged")).toMatchObject({ code: 1, out: expect.stringContaining("work-hours/a.ts:1") });
  });
  test("a value that a later commit removed is still in the push", () => {
    git("commit", "-qm", "one"); git("commit", "-qam", "two");
    expect([guard("tree").code, push().code]).toEqual([0, 1]);
  });
  test("a commit message is checked", () => {
    git("reset", "-q", "--hard", "HEAD~2"); write("work-hours/b.ts", ""); git("add", "."); git("commit", "-qm", "for Rivka");
    expect(push()).toMatchObject({ code: 1, out: expect.stringContaining("message") });
  });
  test("other folders are free, and need no settings", () => {
    git("reset", "-q", "--hard", "HEAD~1"); write("c.ts", "rivka"); git("add", ".");
    expect(guard("staged", "", { WORK_HOURS_CONFIG: "/none" }).code).toBe(0);
  });
  test("without settings a change here is refused", () => {
    write("work-hours/d.ts", ""); git("add", ".");
    expect(guard("staged", "", { WORK_HOURS_CONFIG: "/none" })).toMatchObject({ code: 1, out: expect.stringContaining("settings are missing") });
  });
});
