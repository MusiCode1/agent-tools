import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

const DEFAULT_MAX_LOG_BYTES = 2_000_000;

export function appendJsonl(logPath: string, record: Record<string, unknown>, maxBytes?: number): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const limit = maxBytes !== undefined ? maxBytes : DEFAULT_MAX_LOG_BYTES;
    if (limit > 0 && existsSync(logPath)) {
      try {
        if (statSync(logPath).size > limit) {
          renameSync(logPath, logPath + ".old");
        }
      } catch {
        // ignore rotation race
      }
    }
    appendFileSync(logPath, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // logging must never break a hook
  }
}
