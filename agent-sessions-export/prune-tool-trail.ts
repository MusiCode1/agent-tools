#!/usr/bin/env bun
import { dbTarget, openIndex } from "./connection";
import { pruneToolTrail } from "./tool-trail";

const target = dbTarget();
if (target.path !== undefined && !process.argv.includes("--local")) {
  throw new Error("tool trail maintenance requires the central writer");
}
const db = openIndex(target);
try {
  const { rows } = await db.execute("SELECT 1 FROM sqlite_schema WHERE name='tool_trail' AND type='table'");
  if (rows.length) console.log(`Tool trail expired rows: ${await pruneToolTrail(db)}`);
} finally {
  db.close();
}
