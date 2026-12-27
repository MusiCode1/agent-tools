import { expect, test } from "bun:test";
import { clock } from "../time";
import { readRows } from "./core";

const c = clock("Asia/Jerusalem", 4), columns = { startDate: 0, startTime: 1, endDate: 2, endTime: 3, notes: [5, 6] };
const read = (...cells: string[][]) => readRows(cells, 40, columns, "2026-03", c);

test("reads both clock styles, and a row that ends after midnight", () => {
  const { rows } = read(["05/03/2026", "12:05:00 AM", "05/03/2026", "1:30:00 PM", "", "Fixed the oven page\nsecond line", "shop"], ["5/3/2026", "22:00", "6/3/2026", "01:10"]);
  expect(rows).toEqual([
    { start: c.at("2026-03-05T00:05"), end: c.at("2026-03-05T13:30"), row: 40, note: "Fixed the oven page · shop" },
    { start: c.at("2026-03-05T22:00"), end: c.at("2026-03-06T01:10"), row: 41, note: "" },
  ]);
});
test("a row without a usable end is reported, never guessed", () => {
  expect(read(["05/03/2026", "9:00", "", ""], ["05/03/2026", "9:00", "05/03/2026", "8:00"], ["05/03/2026", "9:00", "31/02/2026", "10:00"], ["05/03/2026", "25:00", "05/03/2026", "26:00"]))
    .toEqual({ rows: [], open: [40, 41, 42, 43] });
});
test("other months, titles and empty lines are left out", () => {
  expect(read(["05/02/2026", "9:00", "05/02/2026", "10:00"], ["Date", "Start"], [])).toEqual({ rows: [], open: [] });
});
