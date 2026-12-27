/** Prints the user messages of the sessions database as JSON lines. Runs as its own process, so the database address stays out of this tool's settings. */
import { join } from "node:path";

const release = process.env.SESSIONS_DB_RELEASE ?? join(import.meta.dir, "../..");
const { dbTarget, openReadIndex } = await import(join(release, "agent-sessions-export/connection.ts"));
const [from, to] = [Number(Bun.argv[2]), Number(Bun.argv[3])];
const STEP = 2 * 3_600_000, SMALLEST = 60_000; // The server refuses large answers.
const db = await openReadIndex(dbTarget());

async function read(a: number, b: number): Promise<Record<string, unknown>[]> {
  try {
    const { rows } = await db.execute({
      sql: `select m.id, m.session_id as session, m.ts as at, s.machine, s.cli, s.title, s.project, substr(m.text, 1, 900) as text,
        s.parent_session_id is not null or coalesce(json_extract(m.extra, '$.isSidechain'), 0) as subagent, coalesce(json_extract(m.extra, '$.isMeta'), 0) as meta
        from messages m join sessions s on s.session_id = m.session_id where m.role = 'user' and m.ts >= ? and m.ts < ? order by m.ts`,
      args: [a, b],
    });
    return rows;
  } catch (e) {
    if (b - a <= SMALLEST) throw e;
    const middle = Math.floor((a + b) / 2);
    return [...await read(a, middle), ...await read(middle, b)];
  }
}

const starts: number[] = [];
for (let a = from; a < to; a += STEP) starts.push(a);
let count = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let a = starts.shift(); a !== undefined; a = starts.shift()) {
    for (const r of await read(a, Math.min(a + STEP, to))) { console.log(JSON.stringify(r)); count++; }
  }
}));
db.close();
console.log(JSON.stringify({ done: count }));
