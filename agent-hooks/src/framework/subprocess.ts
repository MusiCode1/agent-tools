import { spawnSync } from "node:child_process";

const GIT_ENV_STRIP: string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_NAMESPACE",
];

export interface SpawnResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error: boolean;
}

export function buildCleanEnv(stripGit: boolean): Record<string, string> {
  const env: Record<string, string> = {};
  const keys = Object.keys(process.env);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (stripGit && GIT_ENV_STRIP.indexOf(key) >= 0) continue;
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  return env;
}

export function runCommand(
  cmd: string,
  args: string[],
  input: string | undefined,
  timeoutMs: number,
  stripGit: boolean,
): SpawnResult {
  try {
    const res = spawnSync(cmd, args, {
      input: input !== undefined ? input : undefined,
      encoding: "utf8",
      timeout: timeoutMs,
      env: buildCleanEnv(stripGit),
      maxBuffer: 8 * 1024 * 1024,
    });
    const timedOut = res.error !== undefined && String(res.error).indexOf("ETIMEDOUT") >= 0;
    const hasErr = res.error !== undefined;
    return {
      status: res.status,
      stdout: typeof res.stdout === "string" ? res.stdout : "",
      stderr: typeof res.stderr === "string" ? res.stderr : "",
      timedOut,
      error: hasErr,
    };
  } catch {
    return {
      status: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      error: true,
    };
  }
}
