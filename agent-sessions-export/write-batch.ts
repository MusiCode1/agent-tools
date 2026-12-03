import type { Client, InStatement, ResultSet } from "@libsql/client";

// Bound the number of statements and typical Hrana request size. A
// large heavy value is committed as a set of bounded parts.
export const WRITE_BATCH_ROWS = 100;
export const WRITE_BATCH_BYTES = 2 * 1024 * 1024;

export const CLOCK_KEY = "sessions:write_clock";
const HEAVY_PREFIX = "sessions:pending_heavy:";
export const REMOTE_TIMESTAMP = `CAST((SELECT value FROM export_state WHERE key = '${CLOCK_KEY}') AS INTEGER)`;
const advanceClock = `INSERT INTO export_state(key, value)
  SELECT '${CLOCK_KEY}', MAX(CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
                             COALESCE(MAX(updated_at), 0) + 1,
                             COALESCE(${REMOTE_TIMESTAMP}, 0) + 1) FROM messages WHERE true
  ON CONFLICT(key) DO UPDATE SET value = excluded.value`;

export type HeavyRecord = { id: string; blob: Uint8Array };

export async function writeBatch(index: Client, heavy: Client | undefined, statements: InStatement[],
                                 blobs: HeavyRecord[] = [], localClock = false): Promise<ResultSet[]> {
  if (!heavy) {
    if (!localClock) return index.batch(statements, "write");
    return (await index.batch([advanceClock, ...statements], "write")).slice(1);
  }

  const keys = blobs.map(({ id }) => HEAVY_PREFIX + id);
  if (blobs.length) {
    const ids = blobs.map(({ id }) => id);
    const existing = await heavy.execute({
      sql: `SELECT message_id FROM message_heavy WHERE message_id IN (${ids.map(() => "?").join(",")})`,
      args: ids,
    });
    const present = new Set(existing.rows.map(row => row.message_id));
    const missing = blobs.filter(({ id }) => !present.has(id));
    if (missing.length) {
      // A receipt survives an index failure after the blob commit. A later
      // NULL input neither clears the receipt nor erases a stored blob.
      await index.batch(missing.map(({ id }) => ({
        sql: "INSERT OR IGNORE INTO export_state(key, value) VALUES (?, NULL)",
        args: [HEAVY_PREFIX + id],
      })), "write");
      const small = missing.filter(({ blob }) => blob.byteLength <= WRITE_BATCH_BYTES);
      if (small.length) {
        await heavy.batch(small.map(({ id, blob }) => ({
          sql: "INSERT OR IGNORE INTO message_heavy(message_id, heavy) VALUES (?, ?)",
          args: [id, blob],
        })), "write");
      }
      for (const { id, blob } of missing) {
        if (blob.byteLength <= WRITE_BATCH_BYTES) continue;
        const tx = await heavy.transaction("write");
        try {
          const { rowsAffected } = await tx.execute({
            sql: "INSERT OR IGNORE INTO message_heavy(message_id, heavy) VALUES (?, X'')",
            args: [id],
          });
          if (rowsAffected > 0) {
            // The empty parent and all parts become visible together. A replay
            // sees the parent only after the heavyweight payload has committed.
            for (let offset = 0, part = 0; offset < blob.byteLength; offset += WRITE_BATCH_BYTES, part++) {
              await tx.execute({
                sql: "INSERT INTO message_heavy_parts(message_id, part, total_bytes, data) VALUES (?, ?, ?, ?)",
                args: [id, part, blob.byteLength, blob.subarray(offset, offset + WRITE_BATCH_BYTES)],
              });
            }
          }
          await tx.commit();
        } finally { tx.close(); }
      }
    }
  }

  const finish: InStatement[] = [];
  if (keys.length) {
    const placeholders = keys.map(() => "?").join(",");
    finish.push({
      sql: `UPDATE messages SET updated_at = ${REMOTE_TIMESTAMP}
            WHERE id IN (SELECT substr(key, ${HEAVY_PREFIX.length + 1}) FROM export_state
                         WHERE key IN (${placeholders})) RETURNING id`,
      args: keys,
    }, {
      sql: `DELETE FROM export_state WHERE key IN (${placeholders})`,
      args: keys,
    });
  }
  // Serialize timestamps at the index's commit order, including a same-ms
  // write or a clock skew. dump.ts can safely use an exclusive watermark.
  const result = await index.batch([advanceClock, ...statements, ...finish], "write");
  return result.slice(1);
}
