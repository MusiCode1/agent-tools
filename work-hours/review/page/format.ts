/** Numbers and times as the page shows them. */
import { DAY, HOUR, MINUTE } from "../../time";

export const two = (n: number) => String(n).padStart(2, "0");
/** Keeps a time or a range in its order inside right-to-left text. */
export const ltr = (s: string) => `\u2066${s}\u2069`;

/** `h:mm:ss` */
export function exact(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 3600)}:${two(Math.floor(s % 3600 / 60))}:${two(s % 60)}`;
}
/** `h:mm` */
export function short(ms: number): string {
  const m = Math.max(0, Math.round(ms / MINUTE));
  return `${Math.floor(m / 60)}:${two(m % 60)}`;
}
export const money = (ms: number, rate: number, currency: string) => `${currency}${Math.round(ms / HOUR * rate).toLocaleString("he-IL")}`;

/** `wall` is a local clock reading, as `Clock.wall` gives it. */
export const time = (wall: number, seconds = false) => new Date(wall).toISOString().slice(11, seconds ? 19 : 16);
export const isoDay = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);
export const dayOf = (iso: string) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / DAY);
export const dayMonth = (day: number) => { const [, m, d] = isoDay(day).split("-"); return `${d}/${m}`; };
export const weekday = (day: number) => new Date(day * DAY).getUTCDay();
