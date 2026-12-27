/** Turns the cells of an attendance sheet into rows with real times. */
import type { SheetRow } from "../contract";
import type { Clock } from "../time";

/** Column numbers from 0, inside the range that was read. */
export type Columns = { startDate: number; startTime: number; endDate: number; endTime: number; notes: number[] };
export type ReadRows = { rows: SheetRow[]; /** Row numbers of the month that have a start but no usable end. Their time is not covered. */ open: number[] };

function local(date: string, time: string): string | null {
  const d = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(date.trim()), t = /^(\d{1,2}):(\d\d)(?::(\d\d))?(?:\s*([AP])M)?$/i.exec(time.trim());
  if (!d || !t) return null;
  const hour = t[4] ? Number(t[1]) % 12 + (t[4].toUpperCase() === "P" ? 12 : 0) : Number(t[1]);
  if (hour > 23 || Number(t[2]) > 59) return null;
  const two = (x: string | number) => String(x).padStart(2, "0");
  return `${d[3]}-${two(d[2]!)}-${two(d[1]!)}T${two(hour)}:${t[2]}:${t[3] ?? "00"}`;
}

export function readRows(cells: unknown[][], firstRow: number, columns: Columns, month: string, clock: Clock): ReadRows {
  const out: ReadRows = { rows: [], open: [] };
  cells.forEach((line, i) => {
    const cell = (n: number) => String(line[n] ?? "");
    const moment = (date: number, time: number) => { const x = local(cell(date), cell(time)); try { return x ? clock.at(x) : null; } catch { return null; } };
    const [, m, y] = cell(columns.startDate).split("/");
    if (`${y?.trim()}-${m?.padStart(2, "0")}` !== month) return;
    const start = moment(columns.startDate, columns.startTime), end = moment(columns.endDate, columns.endTime), row = firstRow + i;
    if (start === null || end === null || end <= start) { out.open.push(row); return; }
    out.rows.push({ start, end, row, note: columns.notes.map((n) => cell(n).split("\n")[0]!.trim()).filter(Boolean).join(" · ") });
  });
  return out;
}
