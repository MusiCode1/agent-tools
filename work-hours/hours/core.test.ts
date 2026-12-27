import { describe, expect, test } from "bun:test";
import { HOUR, MINUTE, clock, monthRange } from "../time";
import { ASK, type Range, type Rule, askKeys, blocks, classify, counts, coveredBy, propose, without } from "./core";

const c = clock("Asia/Jerusalem", 4), at = c.at;
const message = (when: string, work = true, label = 0) => ({ at: at(when), label, work });
const run = (messages: ReturnType<typeof message>[], covered: Range[] = [], pad = 0) => blocks(messages, (m) => m.work, covered, { gap: 20 * MINUTE, pad, clock: c });

describe("windows", () => {
  test("a gap of exactly the limit keeps one window, a second more starts another", () => {
    expect(run([message("2026-03-05T10:00"), message("2026-03-05T10:20")]).map((b) => b.charge)).toEqual([20 * MINUTE]);
    expect(run([message("2026-03-05T10:00"), message("2026-03-05T10:20:01")]).map((b) => b.charge)).toEqual([0, 0]);
  });
  test("a window counts by its share of work, so parallel conversations do not add up", () => {
    const [b] = run([message("2026-03-05T10:00"), message("2026-03-05T10:00"), message("2026-03-05T10:10", false), message("2026-03-05T10:20")]);
    expect(b).toMatchObject({ elapsed: 20 * MINUTE, charge: 15 * MINUTE, workCount: 3 });
  });
  test("a window without work is not a block, and the input keeps its order", () => {
    const input = Object.freeze([message("2026-03-05T10:20", false), message("2026-03-05T10:00", false)]) as ReturnType<typeof message>[];
    expect(run(input)).toEqual([]);
    expect(input[0]!.at).toBe(at("2026-03-05T10:20"));
  });
  test("labels come from work only, the most common first", () => {
    const [b] = run([message("2026-03-05T10:00", true, 1), message("2026-03-05T10:05", true, 2), message("2026-03-05T10:06", true, 2), message("2026-03-05T10:07", false, 3)]);
    expect(b!.labels).toEqual([2, 1]);
  });
});

describe("time that was already reported", () => {
  const r = (from: number, to: number) => ({ from, to });
  test.each([
    ["all of it", [r(0, 100)], []],
    ["the same range", [r(10, 50)], []],
    ["the start", [r(0, 20)], [r(20, 50)]],
    ["the end", [r(40, 90)], [r(10, 40)]],
    ["the middle", [r(20, 30)], [r(10, 20), r(30, 50)]],
    ["next to it", [r(0, 10), r(50, 60)], [r(10, 50)]],
    ["two that overlap", [r(15, 25), r(20, 30)], [r(10, 15), r(30, 50)]],
  ])("cuts %s", (_name, covered, left) => expect(without(r(10, 50), covered)).toEqual(left));
  test("a single message counts only outside it", () => {
    expect(without(r(10, 10), [r(10, 20)])).toEqual([]);
    expect(without(r(9, 9), [r(10, 20)])).toEqual([r(9, 9)]);
  });
  test("the share is measured again for what is left", () => {
    const covered = coveredBy([{ start: at("2026-03-05T09:00"), end: at("2026-03-05T10:10"), row: 1, note: "" }], [], null);
    const [b] = run([message("2026-03-05T10:00"), message("2026-03-05T10:15"), message("2026-03-05T10:20", false), message("2026-03-05T10:30", false)], covered);
    expect(b).toMatchObject({ elapsed: 20 * MINUTE, workCount: 1 });
    expect(b!.charge).toBeCloseTo(20 * MINUTE / 3);
  });
});

describe("work days", () => {
  test("start at four in the morning, also when the clocks change", () => {
    for (const date of ["2026-03-05", "2026-03-27", "2026-10-25"]) expect(c.day(at(`${date}T04:00`)) - c.day(at(`${date}T03:59`))).toBe(1);
  });
  test("a window over a clock change is as long as the time that passed", () => {
    // Clocks in Israel moved from 02:00 to 03:00 on 27 March 2026, and from 02:00 back to 01:00 on 25 October 2026.
    expect(run([message("2026-03-27T01:50"), message("2026-03-27T03:05")])[0]!.elapsed).toBe(15 * MINUTE);
    expect(at("2026-10-25T02:10") - at("2026-10-25T00:50")).toBe(80 * MINUTE + HOUR);
  });
  test("a month is from its first moment to the next one's", () => {
    const { from, to } = monthRange("2026-12", c);
    expect([c.wall(from), c.wall(to)]).toEqual([Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 1)]);
    expect(() => monthRange("2026-13", c)).toThrow();
    expect(() => at("2026-02-30")).toThrow();
  });
});

describe("proposed rows", () => {
  const day = (length: number) => run([message("2026-03-05T10:00"), ...Array.from({ length: Math.floor(length / (20 * MINUTE)) }, (_, i) => ({ at: at("2026-03-05T10:00") + (i + 1) * 20 * MINUTE, label: 0, work: true })),
    { at: at("2026-03-05T10:00") + length, label: 0, work: true }]);
  test("a day needs the whole minimum", () => {
    expect(propose(day(HOUR), [], HOUR)).toMatchObject({ rows: [{ start: at("2026-03-05T10:00"), end: at("2026-03-05T11:00"), overlaps: false }], short: 0 });
    expect(propose(day(HOUR - 1000), [], HOUR)).toEqual({ rows: [], short: HOUR - 1000 });
  });
  test("a row starts where it is clear of the sheet, and says so when it cannot", () => {
    const work = run([message("2026-03-05T10:00"), message("2026-03-05T10:15"), ...["15:00", "15:20", "15:40", "16:00"].map((t) => message(`2026-03-05T${t}`))]);
    const sheet = (start: string, end: string) => [{ start: at(`2026-03-05T${start}`), end: at(`2026-03-05T${end}`), row: 7, note: "" }];
    expect(propose(work, sheet("11:00", "12:00"), HOUR).rows[0]).toMatchObject({ start: at("2026-03-05T15:00"), overlaps: false });
    expect(propose(work, sheet("11:00", "15:30"), HOUR).rows[0]).toMatchObject({ start: at("2026-03-05T10:00"), overlaps: true });
  });
});

describe("what is work", () => {
  const m = { at: 100, machine: "office", source: "web", thread: "abc-1", project: "shop" };
  const rules: Rule[] = [{ thread: ["abc"], from: 50, to: 100, as: "ignore" }, { thread: ["abc"], project: "shop", as: "work", label: "Shop" }, { machine: "office", as: "ask" }];
  const suggested = new Map([["abc-1", { label: "Maybe" }], ["zzz", { label: "Maybe" }]]);
  test("the first rule that matches decides, and an end is not included", () => {
    expect(classify(m, rules, suggested)).toEqual({ state: "work", label: "Shop", reason: undefined, hide: false, open: false });
    expect(classify({ ...m, at: 99 }, rules, suggested)).toBeNull();
    expect(classify({ ...m, project: "x" }, rules, suggested)?.state).toBe("ask");
  });
  test("a suggestion asks only where no rule decided", () => {
    expect(classify({ ...m, thread: "zzz", machine: "home" }, rules, suggested)).toEqual({ state: "ask", label: "Maybe", reason: undefined, hide: false, open: true });
    expect(classify({ ...m, thread: "yyy", machine: "home" }, rules, suggested)?.state).toBe("other");
    expect(classify({ ...m, thread: "zzz", machine: "home" }, [{ thread: ["zzz"], as: "other" }], suggested)?.state).toBe("other");
  });
  test("the user's answer decides what waits for one, and nothing else", () => {
    const answers = new Map([["a", true], ["b", false]]);
    expect([counts({ key: "a", state: "ask" }, answers), counts({ key: "b", state: "ask" }, answers), counts({ key: "c", state: "ask" }, answers)]).toEqual([true, false, false]);
    expect([counts({ key: "b", state: "work" }, answers), counts({ key: "a", state: "other" }, answers)]).toEqual([true, false]);
  });
  test("a conversation that is partly work asks only about the rest", () => {
    expect(askKeys([{ thread: "a", state: "work" }, { thread: "a", state: "ask" }, { thread: "b", state: "ask" }])).toEqual(["a", `a${ASK}`, "b"]);
  });
});
