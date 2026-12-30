import assert from "node:assert/strict";
import { test } from "node:test";
import { webWake } from "./browser-wake.mjs";

const unresolved = { status: "unavailable", vm_resolution_issue: { kind: "retryable" } };
const sleeping = { vm_id: "paired", vm_state: "SUSPENDED" };

async function simulate(t, data, { submit = true, status = 200, wake = 200, redirect = false } = {}) {
  const calls = [];
  globalThis.location = { href: "https://muse.ai/robots.txt" };
  t.after(() => { delete globalThis.location; });
  const stub = t.mock.method(globalThis, "fetch", async (path, options) => {
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers["x-app-id"], "hatch-web");
    if (path === "/api/session?vm_state=live") {
      if (redirect) location.href = "https://example.org/";
      return Response.json(data, { status });
    }
    assert.equal(path, "/api/hatch/vm/wake");
    assert.equal(options.method, "POST");
    calls.push(JSON.parse(options.body));
    return new Response(null, { status: wake });
  });
  try {
    return [await webWake("paired", submit), calls];
  } finally {
    stub.mock.restore();
  }
}

test("wake only the pinned VM once, including a retryable web lookup failure", async (t) => {
  for (const data of [sleeping, { vmId: "paired", vm_state: "UNKNOWN" }, unresolved]) {
    assert.deepEqual(await simulate(t, data), [0, [{ vm_id: "paired", retry_count: 0 }]]);
    assert.deepEqual(await simulate(t, data, { submit: false }), [15, []]);
  }
});

test("do not post on ambiguous, conflicting, disabled or live sessions", async (t) => {
  for (const [data, code] of [
    [{}, 1], [{ ...unresolved, vm_id: "other" }, 11], [{ ...sleeping, vmId: "other" }, 11],
    [{ ...unresolved, vm_state: "DISABLED" }, 1], [{ ...sleeping, vm_state: "DISABLED" }, 12],
    [{ ...sleeping, vm_state: "RUNNING" }, 14],
  ]) assert.deepEqual(await simulate(t, data), [code, []]);
  assert.deepEqual(await simulate(t, sleeping, { redirect: true }), [1, []]);
});

test("login, refusals and rate limits on either request stay distinct from acceptance", async (t) => {
  for (const [status, code] of [[401, 10], [403, 12], [429, 13], [502, 1]]) {
    assert.deepEqual(await simulate(t, sleeping, { status }), [code, []]);
    const [exit, calls] = await simulate(t, sleeping, { wake: status });
    assert.equal(exit, code);
    assert.equal(calls.length, 1);
  }
});
