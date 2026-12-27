/** Local time from values. Nothing here reads the clock. */
export const HOUR = 3_600_000, DAY = 24 * HOUR, MINUTE = 60_000;

export type Clock = {
  /** The local clock reading, as if it was UTC. For display and for days, never for durations. */
  wall(at: number): number;
  /** The work day, counted from 1970-01-01. It starts at `dayStartHour`. */
  day(at: number): number;
  /** The moment of a local time such as `2026-01-31T09:30`. */
  at(local: string): number;
};

export function clock(timeZone: string, dayStartHour: number): Clock {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  });
  const QUARTER = 15 * MINUTE; // Clocks change only on a quarter of an hour, so one lookup is enough for each.
  const offsets = new Map<number, number>();
  const offset = (at: number) => {
    const slot = Math.floor(at / QUARTER);
    let value = offsets.get(slot);
    if (value === undefined) {
      const p = Object.fromEntries(format.formatToParts(slot * QUARTER).map((x) => [x.type, Number(x.value)])) as Record<string, number>;
      value = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - slot * QUARTER;
      offsets.set(slot, value);
    }
    return value;
  };
  const wall = (at: number) => at + offset(at);
  return {
    wall,
    day: (at) => Math.floor((wall(at) - dayStartHour * HOUR) / DAY),
    at: (local) => {
      const m = /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d)(?::(\d\d))?)?$/.exec(local);
      const utc = m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)) : NaN;
      if (!m || new Date(utc).toISOString().slice(0, 10) !== local.slice(0, 10)) throw new Error(`Not a local time: ${local}`);
      const first = utc - offset(utc - offset(utc));
      return wall(first) === utc ? first : utc - offset(first); // The second try is for the hours around a clock change.
    },
  };
}

/** The first moment of a month such as `2026-01`, and of the one after it. */
export function monthRange(month: string, c: Clock): { from: number; to: number } {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!m) throw new Error(`Not a month: ${month}`);
  const next = new Date(Date.UTC(+m[1]!, +m[2]!, 1)).toISOString().slice(0, 7);
  return { from: c.at(`${month}-01`), to: c.at(`${next}-01`) };
}
