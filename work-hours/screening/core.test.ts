import { expect, test } from "bun:test";
import { clock } from "../time";
import { outsideScores } from "./classifier";
import { candidates, examples, gate, type Masking, masker, snippet, suggest } from "./core";

const rules: Masking = { names: ["Dana", "Dana Levi", "דנה"], replace: [{ pattern: /acme/giu, with: "the employer" }], sensitive: [/salary/iu], skipProjects: ["diary"] };
const words = { title: "Title", project: "Project", messages: "Messages" };
const told = (text: string, more = {}) => ({ at: 0, thread: "t1", title: "Fix the report", project: "app", text, ...more });

test("masking removes names, addresses, links, paths, keys and long numbers", () => {
  const out = masker(rules)("Dana Levi and לדנה wrote to dana@example.com from https://x.example/a about /home/someone/file, sk-abc123 and 0501234567 at ACME");
  for (const bad of ["Dana", "Levi", "דנה", "example", "someone", "sk-", "050", "ACME"]) expect(out).not.toContain(bad);
  expect(out).toContain("the employer");
});
test("masking keeps a word that only contains a name", () => expect(masker(rules)("Danamite test")).toBe("Danamite test"));

test("a private project, a private title or many private messages stop the whole conversation", () => {
  const mask = masker(rules), long = "please correct the totals in the report";
  const make = (list: ReturnType<typeof told>[]) => snippet(list, rules, mask, words);
  expect(make([told(long)])?.text).toContain("correct the totals");
  expect(make([told(long, { project: "diary" })])).toBeNull();
  expect(make([told(long, { title: "My salary" })])).toBeNull();
  const secret = told("what should my salary be next year?");
  expect(make([secret, secret, secret])).toBeNull();
  expect(make([secret, told(long)])?.text).not.toContain("salary");
});

test("only text that was read in this exact form is sent", () => {
  const s = (thread: string, hash: string) => ({ thread, title: "", text: "", hash });
  const { send, waiting } = gate([s("ok", "1"), s("changed", "2"), s("held", "3"), s("new", "4")],
    { ok: { hash: "1", send: true }, changed: { hash: "old", send: true }, held: { hash: "3", send: false } });
  expect(send.map((x) => x.thread)).toEqual(["ok"]);
  expect(waiting.map((x) => x.thread)).toEqual(["changed", "new"]);
});

test("answered conversations stay, and only the most likely others are asked", () => {
  const before = { answered: { score: 0.6 }, dropped: { score: 0.9 } };
  const scored = [{ thread: "a", score: 0.7 }, { thread: "b", score: 0.95 }, { thread: "c", score: 0.8 }, { thread: "low", score: 0.2 }, { thread: "answered", score: 0.1 }];
  const out = suggest(scored, before, new Set(["answered"]), { b: { hash: "", send: true, label: "Report" } }, { cut: 0.5, max: 2 });
  expect(Object.keys(out)).toEqual(["answered", "b", "c"]);
  expect(out.answered!.score).toBe(0.6);
  expect(out.b!.label).toBe("Report");
});

const judged = (thread: string, at: number, state: "work" | "other" | "ask", open = state === "other") => ({ ...told("x"), thread, at, state, open });
test("a conversation is one example a day, and work when most of its messages are", () => {
  const day = 86_400_000, list = [judged("a", 0, "work"), judged("a", 1, "work"), judged("a", 2, "other"), judged("a", day, "work"), judged("a", day + 1, "other")];
  expect(examples(list, new Map(), clock("UTC", 0)).map((e) => e.work)).toEqual([true, false]);
});
test("the user's answers are learned, and what waits for an answer is not", () => {
  const list = [judged("yes", 0, "other"), judged("no", 0, "ask"), judged("waits", 0, "ask")];
  expect(examples(list, new Map([["yes", true], ["no", false]]), clock("UTC", 0)).map((e) => [e.group, e.work])).toEqual([["yes", true], ["no", false]]);
});
test("only undecided conversations that could change the total are read", () => {
  const list = [judged("likely", 50, "other"), judged("unlikely", 50, "other"), judged("reported", 5, "other"), judged("half", 5, "other"), judged("half", 50, "other"),
    judged("answered", 50, "other"), judged("rule", 50, "other", false), judged("work", 50, "work")];
  const names = (scores: Map<string, number> | null) => candidates(list, new Map([["answered", false]]), [{ from: 0, to: 10 }], scores, 0.3).map((l) => l[0]!.thread);
  expect(names(new Map([["likely", 0.3], ["unlikely", 0.29], ["reported", 1], ["half", 0.5], ["answered", 1], ["rule", 1], ["work", 1]]))).toEqual(["likely", "half"]);
  expect(names(null)).toEqual(["likely", "unlikely", "half"]);
});

const sample = Array.from({ length: 30 }, (_, i) => ({ group: `g${i}`, work: i % 3 === 0, text: i % 3 === 0 ? `invoice for client number ${i} and payment` : `recipe for soup number ${i} and bread` }));
test("the classifier separates two clear subjects", () => {
  const p = outsideScores(sample, [])!;
  expect(Math.min(...p.filter((_, i) => sample[i]!.work))).toBeGreaterThan(Math.max(...p.filter((_, i) => !sample[i]!.work)));
});
test("a conversation is never scored by a model that learned from it", () => {
  const odd = { group: "odd", work: true, text: "zebra zebra zebra" };
  const [a, b] = [true, false].map((work) => outsideScores([...sample, { ...odd, work }], [{ ...odd, work }])!.at(-1)!);
  expect(a).toBeCloseTo(b!, 6);
});
test("nothing is learned from one kind only", () => expect(outsideScores(sample.map((e) => ({ ...e, work: true })), [])).toBeNull());
