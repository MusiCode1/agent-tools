import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { type SourceResult } from "./render";
import { STATUS_ID, asRecord, readJson, updateObservation, utcStamp } from "./status";

const run = promisify(execFile);
const HOUR = 3600;
const DAY = 24 * HOUR;
const REPO_WARNING = 300;

export function refreshState(): string | null {
  const path = process.env.ASK_REFRESH_STATE ?? "";
  return isAbsolute(path) ? path : null;
}

export function indexWarningSeconds(): number {
  return refreshState() ? 2 * HOUR : DAY;
}

export function validRevision(value: unknown): string | null {
  return typeof value === "string" && /^(?:[\da-f]{40}|[\da-f]{64})$/.test(value) ? value : null;
}

export function indexCycle(confdir: string) {
  const path = join(confdir, "ask-index-status.json");
  if (!existsSync(path)) return { index_cycle: null, last_index_success: null };
  const receipt = asRecord(readJson(path, 4096));
  const stamp = receipt.last_index_success;
  if (receipt.schema !== 1 || (receipt.metadata !== "ok" && receipt.metadata !== "error") ||
      (stamp !== null && !utcStamp(stamp))) {
    return { index_cycle: "error", last_index_success: null };
  }
  return { index_cycle: receipt.metadata, last_index_success: stamp as string | null };
}

export function documentProofRevisions(confdir: string, knowledgeBase: string, prefixes: Iterable<string>): Map<string, string> {
  const revisions = new Map<string, string>();
  if (!confdir.startsWith(join(realpathSync(knowledgeBase), "ask-generations") + "/") ||
      !basename(confdir).startsWith("generation-")) return revisions;
  const receipt = indexCycle(confdir);
  if (receipt.index_cycle !== "ok" || !receipt.last_index_success) return revisions;
  const source = asRecord(readJson(join(confdir, "ask-index-status.json")));
  const indexed = asRecord(source.repositories);
  for (const prefix of prefixes) {
    const name = basename(prefix);
    const revision = Object.hasOwn(indexed, name) ? validRevision(indexed[name]) : null;
    if (revision) revisions.set(prefix, revision);
  }
  return revisions;
}

export function refreshStatus(state: string, confdir: string, completed: string | null) {
  const manifest = asRecord(readJson(join(state, "repos.json")));
  const attempt = asRecord(readJson(join(state, "index-attempt.json")));
  const receipt = completed ? asRecord(readJson(join(confdir, "ask-index-status.json"))) : {};
  const indexed = asRecord(receipt.repositories);
  const legacy = validRevision(receipt.knowledge_revision);
  const rows = manifest.schema === 1 ? asRecord(manifest.repositories) : {};
  const { status } = attempt;
  const at = attempt.schema === 1 && (status === "running" || status === "error") ? utcStamp(attempt.at) : null;
  const refresh = at && (!completed || Date.parse(at) > Date.parse(completed)) ? { status: status as string, at } : null;
  const attempted = refresh ? asRecord(attempt.repositories) : {};
  const repos = Object.keys(rows).sort().flatMap((id) => {
    const item = asRecord(rows[id]);
    if (!STATUS_ID.test(id) || rows[id] === null || typeof rows[id] !== "object" || Array.isArray(rows[id])) return [];
    const synced = validRevision(item.synced_revision);
    // A legacy single-repository receipt has no public repository ID. Use the
    // manifest to associate it when it proves the same revision.
    const indexedSha = Object.hasOwn(indexed, id) ? validRevision(indexed[id]) : synced && synced === legacy ? legacy : null;
    const checked = utcStamp(item.last_checked_at);
    const syncedAt = utcStamp(item.last_synced_at);
    const sync = item.sync_status === "ok" || item.sync_status === "error" ? item.sync_status : "unknown";
    const pending = synced ? synced !== indexedSha : null;
    const failed = pending && refresh?.status === "error" && synced === validRevision(attempted[id]);
    const status = sync === "error" || failed ? "error" : sync !== "ok" || !synced ? "unknown" : pending ? "pending" : "ready";
    return [{ id, synced_revision: synced, indexed_revision: indexedSha, pending, sync_status: sync,
      last_checked_at: checked, last_synced_at: syncedAt, status }];
  });
  return { repos, refresh };
}

export function knowledgeUpdateStatus(result: SourceResult, now: number): void {
  const completed = utcStamp(result.last_index_success, now);
  const threshold = indexWarningSeconds();
  const refresh = asRecord(result.index_refresh);
  const check = utcStamp(refresh.at, now) || completed;
  const outcome = String(refresh.status || result.index_cycle || (completed ? "ok" : "unknown"));
  const index = updateObservation(check, completed, outcome, threshold, now);
  if (outcome === "running" && index.update_status !== "delayed") {
    index.update_status = (index.success_age_seconds ?? 0) >= threshold ? "delayed" : "pending";
  }
  result.index_update = index;
  for (const row of result.repositories ?? []) {
    const repo = row as unknown as ReturnType<typeof refreshStatus>["repos"][number];
    const indexed = repo.indexed_revision ? completed : null;
    const checked = repo.last_checked_at;
    const sync = updateObservation(checked, repo.sync_status === "ok" ? checked : null, repo.sync_status, REPO_WARNING, now);
    const age = indexed ? Math.trunc((now - Date.parse(indexed)) / 1000) : null;
    if (sync.update_status === "ok") {
      if (repo.status === "error") sync.update_status = "error";
      else if (repo.pending) sync.update_status = "pending";
      else if (repo.status === "unknown" || !indexed) sync.update_status = "unknown";
      else if (age !== null && age >= threshold) sync.update_status = "delayed";
    }
    Object.assign(row, sync, { last_indexed_at: indexed, index_age_seconds: age });
  }
}

export async function recollServiceStatus(confdir: string) {
  let monitor: string | null = null;
  let completed: string | null = null;
  function canonical(path: string) {
    try { return realpathSync(path); } catch { return path; }
  }
  const fields = "ExecStart,ActiveState,Type,Result,ExecMainCode,ExecMainStatus,ExecMainExitTimestamp";
  for (const scope of ["--user", "--system"]) {
    let output: string;
    try {
      output = (await run("systemctl", [scope, "show", "recoll*.service", "--property=" + fields, "--timestamp=unix"],
        { timeout: 1000, env: { ...process.env, LC_ALL: "C" } })).stdout;
    } catch {
      continue;
    }
    for (const block of output.trim().split("\n\n")) {
      const unit = Object.fromEntries([...block.matchAll(/^([^=]+)=(.*)$/gm)].map(([, key, value]) => [key, value]));
      const argv = /argv\[\]=([^;]+?) ;/.exec(unit.ExecStart ?? "");
      const command = argv?.[1].split(/\s+/);
      if (!command || basename(command[0]) !== "recollindex") continue;
      const path = command.indexOf("-c") + 1;
      if (!path || !command[path] || canonical(command[path]) !== canonical(confdir)) continue;
      if (command.includes("-m")) monitor = unit.ActiveState ?? null;
      else if (unit.Type === "oneshot" && unit.Result === "success" && unit.ExecMainCode === "1" && unit.ExecMainStatus === "0") {
        const stamp = (unit.ExecMainExitTimestamp ?? "").replace(/^@/, "");
        if (!/^\d{1,10}(?:\.\d+)?$/.test(stamp)) continue;
        const iso = new Date(Number(stamp) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
        if (!completed || iso > completed) completed = iso;
      }
    }
  }
  return { monitor, last_index_success: completed };
}
