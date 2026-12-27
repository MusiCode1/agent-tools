/** Reads the attendance sheet. This tool has no way to write to it. */
import type { Config } from "../config";
import { run } from "../shell";
import { type ReadRows, readRows } from "./core";

export async function readSheet(sheet: NonNullable<Config["sheet"]>, month: string, clock: Config["clock"]): Promise<ReadRows> {
  let answer: { values?: unknown };
  try { answer = JSON.parse(await run(["gog", "-a", sheet.account, "sheets", "get", sheet.id, sheet.range, "--no-input", "--json"], "", 60_000)); }
  catch (e) { throw new Error(`Nothing was changed, because the sheet did not answer: ${(e as Error).message}`); }
  const cells = answer.values ?? []; // An empty range has no values at all.
  if (!Array.isArray(cells) || !cells.every(Array.isArray)) throw new Error("The sheet answered in an unknown form");
  return readRows(cells, sheet.firstRow, sheet.columns, month, clock);
}
