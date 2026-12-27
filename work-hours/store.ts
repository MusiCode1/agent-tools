/** The private files of one month. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Store = { read<T>(name: string, missing: T): T; write(name: string, value: unknown): void };

/** Files are readable only by the user, and a reader never sees a half-written one. */
export function openStore(state: string, month: string): Store {
  const file = (name: string) => join(state, month, `${name}.json`);
  return {
    read: (name, missing) => {
      try { return JSON.parse(readFileSync(file(name), "utf8")); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return missing; throw e; }
    },
    write: (name, value) => {
      mkdirSync(join(state, month), { recursive: true, mode: 0o700 });
      const next = `${file(name)}.${process.pid}.tmp`;
      writeFileSync(next, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600, flush: true });
      renameSync(next, file(name));
    },
  };
}
