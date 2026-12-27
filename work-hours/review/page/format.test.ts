import { expect, test } from "bun:test";
import { dayMonth, dayOf, exact, isoDay, money, short, time, weekday } from "./format";

test("lengths are rounded, and never negative", () => {
  expect([exact(3_661_499), exact(-5), short(3_629_999), short(3_630_000)]).toEqual(["1:01:01", "0:00:00", "1:00", "1:01"]);
});
test("days and times", () => {
  const day = dayOf("2026-03-01");
  expect([isoDay(day), dayMonth(day), weekday(day)]).toEqual(["2026-03-01", "01/03", 0]);
  expect(time(Date.UTC(2026, 2, 1, 9, 5, 7), true)).toBe("09:05:07");
  expect(money(5_400_000, 1000, "€")).toBe("€1,500");
});
