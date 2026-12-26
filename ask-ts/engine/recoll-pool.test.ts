import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "./args";
import { Knowledge } from "./knowledge";
import { RecollPool, RecollTimeout, RecollWorkerFailure } from "./recoll-pool";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const action of cleanup.splice(0).reverse()) action();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ask-recoll-lease-"));
  const worker = join(root, "worker");
  const mode = join(root, "mode");
  const begins = join(root, "begins");
  writeFileSync(worker, `#!/usr/bin/env python3
import json, os, sys, time
from pathlib import Path
for line in sys.stdin:
    request = json.loads(line)
    op = request["op"]
    if op == "begin":
        with open(${JSON.stringify(begins)}, "a") as log:
            print(request["confdir"], file=log)
        current = Path(${JSON.stringify(mode)}).read_text()
        if current == "baseline_timeout":
            time.sleep(60)
        if current == "crash":
            sys.exit(22)
        result = {"resolved_confdir": request["confdir"], "pid": os.getpid()}
    elif op == "pid":
        result = {"pid": os.getpid()}
    elif op == "query":
        doc = {"kind": "entity", "space": "wiki", "lifecycle": "current"}
        result = {"total": 0, "docs": [doc] if request["expr"].startswith("kind:*") else []}
    elif op == "term_match":
        if current == "expansion_timeout":
            time.sleep(60)
        result = {"terms": []}
    else:
        result = {}
    print(json.dumps({"ok": True, **result}), flush=True)
`);
  chmodSync(worker, 0o700);
  writeFileSync(mode, "ok");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const pool = new RecollPool(worker, 1, 350);
  cleanup.push(() => pool.close());
  return { root, pool, begins, change: (value: string) => writeFileSync(mode, value) };
}

test("reuses a healthy process and restarts a worker after timeout and crash", async () => {
  const { root, pool, change } = fixture();
  const process = () => pool.run(root, false, (lease) => lease.request<{ pid?: number }>({ op: "pid" }));
  // The fake worker exposes its PID in the reply without opening an actual database.
  const first = await process();
  expect(await process()).toEqual(first);
  change("baseline_timeout");
  await expect(process()).rejects.toBeInstanceOf(RecollTimeout);
  change("ok");
  const second = await process();
  expect(second.pid).not.toBe(first.pid);
  change("crash");
  await expect(process()).rejects.toBeInstanceOf(RecollWorkerFailure);
  change("ok");
  expect((await process()).pid).not.toBe(second.pid);
});

test("keeps a completed baseline when expansion exhausts the lease budget", async () => {
  const { root, pool, change } = fixture();
  const before = process.env.HOME;
  process.env.HOME = root;
  cleanup.push(() => {
    if (before === undefined) delete process.env.HOME;
    else process.env.HOME = before;
  });
  mkdirSync(join(root, ".recoll"));
  const search = new Knowledge(pool);
  const args = parseArgs(["--knowledge", "widget"], null);
  if (args.command !== "search") throw new Error("expected a search");
  change("expansion_timeout");
  expect(await search.search(args, 12)).toMatchObject({ source: "knowledge", total: 0, hits: [],
    language: { status: "partial", error_code: "EXPANSION_TIMEOUT" } });
  change("ok");
  expect(await search.search(args, 12)).toMatchObject({ source: "knowledge", total: 0, hits: [] });
});

test("closing after a lease handoff prevents the waiting query from starting", async () => {
  const { pool, begins } = fixture();
  const started: string[] = [];
  // One worker. Releasing A grants B the worker in run's finally, before
  // A's promise settles. Close while B is still returning from await borrow().
  const first = pool.run("A", false, async () => { started.push("A"); });
  const second = pool.run("B", false, async () => { started.push("B"); });
  const closed = first.then(() => pool.close());
  await Promise.all([closed, expect(second).rejects.toBeInstanceOf(RecollWorkerFailure)]);
  expect(started).toEqual(["A"]);
  expect(readFileSync(begins, "utf8")).toBe("A\n");
});
