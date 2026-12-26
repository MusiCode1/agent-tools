import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export const SOURCES = ["knowledge", "sessions", "comms", "diary"] as const;
export type Source = typeof SOURCES[number];

export interface AccessConfig {
  host: string;
  team: string;
  aud: string;
  emails: string[];
}

export interface ClientConfig {
  name: string;
  sha256: string;
  sources?: Source[] | null;
}

export interface IndexedConfig {
  index_root: string;
  git_root: string;
  remote: string;
}

export interface Config {
  listen: string[];
  ask: string;
  roots: string[];
  obsidian: Record<string, string>;
  indexed_repositories: Record<string, IndexedConfig>;
  access: AccessConfig | null;
  clients: ClientConfig[];
}

export function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? homedir() + path.slice(1) : path;
}

export function loadConfig(): Config {
  const name = expandHome(process.env.ASK_WEB_CONFIG ?? "~/.config/ask-web/config.json");
  const defaults: Config = {
    listen: ["127.0.0.1:4390"],
    ask: process.env.ASK_WEB_ASK ? expandHome(process.env.ASK_WEB_ASK) : resolve("ask/ask"),
    roots: ["~/Projects"],
    obsidian: {},
    indexed_repositories: {},
    access: null,
    clients: [],
  };
  return existsSync(name) ? { ...defaults, ...JSON.parse(readFileSync(name, "utf8")) } : defaults;
}

export function stateDir(): string {
  return expandHome(process.env.ASK_WEB_STATE ?? "~/.local/state/ask-web");
}
