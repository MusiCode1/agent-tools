/** Asks the Jev decision model, through a gateway that promises to keep nothing and to train on nothing. */
import { readFileSync, statSync } from "node:fs";
import type { Snippet } from "./core";

const MODEL = "typesafe-ai/jev-1.16.0", PROVIDER = "typesafe-ai", GATEWAY = "https://ai-gateway.vercel.sh/v1/";
const PRIVACY = { only: [PROVIDER], zeroDataRetention: true, disallowPromptTraining: true };
type Json = Record<string, any>;

async function call(key: string, path: string, body?: unknown): Promise<Json> {
  const r = await fetch(GATEWAY + path, {
    method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(30_000), // A redirect would carry the key to another address.
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!r.ok) throw new Error(`The decision model answered ${r.status}`);
  return await r.json() as Json;
}

/** The chance that each conversation is work, by the hash of its text. Stops before a call when `maxUsd` was spent. */
export async function askJev(snippets: Snippet[], question: string, keyFile: string, maxUsd: number, save: (hash: string, score: number) => void): Promise<number> {
  if (!snippets.length) return 0;
  if (statSync(keyFile).mode & 0o077) throw new Error(`Other users can read ${keyFile}`);
  const key = readFileSync(keyFile, "utf8").trim();
  const offers = ((await call(key, "models/endpoints")).data as Json[]).filter((e) => e.model_id === MODEL);
  if (!offers.length || !offers.every((e) => e.has_zdr === true && e.has_no_training === true)) throw new Error("The decision model no longer promises to keep nothing, so nothing was sent");
  const waiting = [...snippets];
  let spent = 0;
  const worker = async () => {
    for (let s = waiting.shift(); s; s = waiting.shift()) {
      if (spent >= maxUsd) throw new Error(`The limit of $${maxUsd} was reached`);
      const d = await call(key, "decisions", { model: MODEL, input: s.text, questions: [{ type: "predicate", name: "work", instructions: question }], providerOptions: { gateway: PRIVACY } });
      const gateway = d.provider_metadata?.gateway, cost = Number(gateway?.gatewayCost), score = d.answers?.[0]?.probability;
      if (gateway?.routing?.finalProvider !== PROVIDER || !Number.isFinite(cost) || typeof score !== "number") throw new Error("The decision model answered in an unknown form");
      spent += cost;
      save(s.hash, score);
    }
  };
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => worker().catch((e) => { waiting.length = 0; throw e; })));
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  return spent;
}
