import type { Client, InStatement, ResultSet } from "@libsql/client";

// Bound the number of statements and typical Hrana request size. A single
// large record still travels intact and a rejected batch can be replayed.
export const WRITE_BATCH_ROWS = 100;
export const WRITE_BATCH_BYTES = 2 * 1024 * 1024;

export const CLOCK_KEY = "sessions:write_clock";
export const REMOTE_TIMESTAMP = `CAST((SELECT value FROM export_state WHERE key = '${CLOCK_KEY}') AS INTEGER)`;
const advanceClock = `INSERT INTO export_state(key, value)
  SELECT '${CLOCK_KEY}', MAX(CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
                             COALESCE(MAX(updated_at), 0) + 1,
                             COALESCE(${REMOTE_TIMESTAMP}, 0) + 1) FROM messages WHERE true
  ON CONFLICT(key) DO UPDATE SET value = excluded.value`;

export async function writeBatch(index: Client, statements: InStatement[], useWriteClock: boolean): Promise<ResultSet[]> {
  if (!useWriteClock) return index.batch(statements, "write");
  // Use commit order for the source and backup watermarks.
  return (await index.batch([advanceClock, ...statements], "write")).slice(1);
}
