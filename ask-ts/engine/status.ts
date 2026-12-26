import { openSync, readSync, closeSync } from "node:fs";
import type { Observation } from "./render";

export const STATUS_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

export function readJson(path: string, limit = 1024 * 1024): unknown {
  try {
    const fd = openSync(path, "r");
    try {
      const raw = Buffer.alloc(limit + 1);
      const size = readSync(fd, raw, 0, raw.length, null);
      return size <= limit ? JSON.parse(raw.toString("utf8", 0, size)) : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function utcStamp(value: unknown, now = Date.now()): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|[+-]00(?::?00)?)$/.exec(value);
  if (!match) return null;
  const [, date, time, fraction] = match;
  const parsed = Date.parse(value.replace(/[+-]00$/, "+00:00"));
  if (!Number.isFinite(parsed) || parsed > now || new Date(parsed).toISOString().slice(0, 10) !== date) return null;
  return `${date}T${time}${Number(fraction) ? "." + fraction.slice(0, 6).padEnd(6, "0") : ""}Z`;
}

export function updateObservation(checked: string | null, success: string | null, outcome: string, threshold: number, now: number): Observation {
  const checkAge = checked ? Math.trunc((now - Date.parse(checked)) / 1000) : null;
  const successAge = success ? Math.trunc((now - Date.parse(success)) / 1000) : null;
  let status = "unknown";
  if (checkAge !== null) {
    if (checkAge >= threshold) status = "delayed";
    else if (outcome === "error") status = "error";
    else if (outcome === "ok" && successAge !== null) status = successAge >= threshold ? "delayed" : "ok";
  }
  return { update_status: status, last_outcome: outcome, last_checked_at: checked, last_success_at: success,
    check_age_seconds: checkAge, success_age_seconds: successAge, warning_after_seconds: threshold };
}

export function timestamp(now = Date.now()): string {
  return new Date(now).toISOString().replace(/\.(\d{3})Z$/, ".$1000+00:00");
}
