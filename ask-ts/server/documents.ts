import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize, resolve } from "node:path";
import { sameDigest, sha256 } from "./auth";
import { expandHome, type IndexedConfig } from "./config";

const TEXT_LIMIT = 2_000_000;
const DENIED = /^(?:\.env(?:\..*)?|.*\.(?:pem|key)|id_(?:rsa|ed25519).*|\.credentials.*|auth\.json|oauth_creds\.json|.*token.*\.json|\.git|\.ssh)$/;
const MARKDOWN = new Set([".md", ".markdown", ".mdx"]);
const REVISION = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SHA256 = /^[a-f0-9]{64}$/;
export const INDEXED = "indexed:";
export class IndexedDocumentUnavailable extends Error {}

type Anchor = { start_line: number; end_line: number };
type Proof = { path?: string; repository?: string; revision?: string; sha256?: string };
type Description = {
  path: string; name: string; where: string[]; reader?: string; source_anchor?: Anchor;
};
type GitRepository = { indexRoot: string; gitRoot: string; remote: string };
type Mapping = { rid: string; repo: GitRepository; inner: string | null };
type Readable = {
  path: string; name: string; obsidian: string; where?: string[]; revision?: string; source_anchor?: Anchor;
  kind: "text" | "markdown" | "binary"; cut?: boolean; text: string;
};

function beneath(path: string, root: string): boolean {
  return path === root || path.startsWith(root === "/" ? root : root + "/");
}

function relativeTo(path: string, root: string): string {
  return path === root ? "" : path.slice(root === "/" ? 1 : root.length + 1);
}

function allowedParts(path: string): boolean {
  const segments = path.split("/").filter(Boolean);
  return segments.length > 0 && segments.every((part) => part !== ".." && !DENIED.test(part));
}

function absolute(path: string): string {
  const prefixed = isAbsolute(path) ? path : homedir() + "/" + path;
  // Match pathlib's lexical handling without collapsing '..' before policy checks.
  return "/" + prefixed.split("/").filter((part) => part && part !== ".").join("/");
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return join(canonical(dirname(path)), basename(path));
  }
}

function stem(path: string): string {
  return basename(path, extname(path));
}

function git(root: string, ...args: string[]): Buffer {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return execFileSync("git", ["--no-replace-objects", "--literal-pathspecs", "-C", root, ...args], {
    stdio: ["ignore", "pipe", "pipe"], timeout: 2000, maxBuffer: TEXT_LIMIT + 1,
    env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
  });
}

function blob(repo: GitRepository, inner: string, revision: string): Buffer | null {
  const root = repo.gitRoot;
  const target = join(root, inner);
  if (realpathSync(root) !== root || canonical(target) !== target) return null;
  if (git(root, "rev-parse", "--show-toplevel").toString().replace(/\n$/, "") !== root) return null;
  const origins = git(root, "config", "--local", "--get-all", "remote.origin.url");
  if (!origins.equals(Buffer.from(repo.remote + "\n"))) return null;
  const tree = git(root, "ls-tree", "-z", revision + "^{commit}", "--", inner);
  const tab = tree.indexOf(9);
  if (tab < 0 || !tree.subarray(tab + 1).equals(Buffer.from(inner + "\0"))) return null;
  const [mode, kind, oid] = tree.subarray(0, tab).toString().split(" ");
  if (!["100644", "100755"].includes(mode) || kind !== "blob" || !REVISION.test(oid)) return null;
  const size = Number(git(root, "cat-file", "-s", oid).toString().trim());
  return size > 0 && size <= TEXT_LIMIT ? git(root, "cat-file", "blob", oid) : null;
}

function verifiedAnchor(raw: Buffer, anchor: unknown): Anchor | null {
  if (!anchor || typeof anchor !== "object") return null;
  const { start_line: start, end_line: end, text } = anchor as Anchor & { text: string };
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > start + 4 ||
      typeof text !== "string" || !text || Array.from(text).length > 360) return null;
  let lines: string[];
  try {
    lines = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw).split("\n");
  } catch {
    return null;
  }
  return end <= lines.length && text === lines.slice(start - 1, end).map((line) => line.replace(/\r+$/, "")).join("\n")
    ? { start_line: start, end_line: end } : null;
}

function safeBase64(token: string): Buffer {
  if (!/^[\w-]+={0,2}$/.test(token) || token.length % 4 !== 0) throw new Error("invalid token");
  return Buffer.from(token, "base64url");
}

function encodeComponent(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase());
}

function formatDocument(path: string, info: Omit<Readable, "kind" | "text">, raw: Buffer): Readable {
  if (raw.subarray(0, 8192).includes(0)) return { ...info, kind: "binary", text: "" };
  return { ...info, kind: MARKDOWN.has(extname(path)) ? "markdown" : "text",
           cut: raw.length > TEXT_LIMIT, text: raw.subarray(0, TEXT_LIMIT).toString("utf8") };
}

export class Documents {
  private readonly roots: string[];
  private readonly vaults: Array<[string, string]>;
  private readonly repositories = new Map<string, GitRepository>();

  constructor(roots: string[], vaults: Record<string, string>, indexed: Record<string, IndexedConfig>,
              private readonly key: Buffer) {
    this.roots = roots.map((root) => canonical(resolve(expandHome(root))));
    this.vaults = Object.entries(vaults)
      .map(([path, vault]): [string, string] => [canonical(resolve(expandHome(path))), vault])
      .sort(([a], [b]) => b.length - a.length);

    for (const [rid, entry] of Object.entries(indexed ?? {})) {
      const indexRoot = absolute(entry.index_root);
      const gitRoot = expandHome(entry.git_root);
      if (!isAbsolute(entry.index_root) || basename(indexRoot) !== rid || !allowedParts(indexRoot) ||
          !isAbsolute(gitRoot) || gitRoot !== canonical(gitRoot) ||
          !this.roots.some((root) => beneath(gitRoot, root) &&
            (gitRoot === root || allowedParts(relativeTo(gitRoot, root)))) ||
          !entry.remote || [...this.repositories.values()].some((repo) =>
            beneath(indexRoot, repo.indexRoot) || beneath(repo.indexRoot, indexRoot))) {
        throw new Error("invalid indexed repository");
      }
      this.repositories.set(rid, { indexRoot, gitRoot, remote: entry.remote });
    }
  }

  mapping(path: string): Mapping | undefined {
    const target = absolute(path);
    const normalized = normalize(target);
    for (const [rid, repo] of this.repositories) {
      if (beneath(target, repo.indexRoot) || beneath(normalized, repo.indexRoot)) {
        const inner = relativeTo(normalized, repo.indexRoot);
        return { rid, repo, inner: target === normalized && allowedParts(inner) ? inner : null };
      }
    }
  }

  proofPrefixes(): string[] {
    return [...this.repositories.values()].map(({ indexRoot }) => "--document-proof-prefix=" + indexRoot);
  }

  private verifiedBytes(mapping: Mapping, revision: unknown, digest: unknown): Buffer | null {
    if (!mapping.inner || typeof revision !== "string" || !REVISION.test(revision) ||
        typeof digest !== "string" || !SHA256.test(digest)) return null;
    try {
      const raw = blob(mapping.repo, mapping.inner, revision);
      return raw && !raw.includes(0) && sha256(raw) === digest ? raw : null;
    } catch {
      return null;
    }
  }

  private signature(payload: Buffer): string {
    return createHmac("sha256", this.key).update("ask-web indexed document v1\0").update(payload).digest("hex");
  }

  indexedHit(mapping: Mapping, proof: Proof = {}, rawAnchor?: unknown): [Description | null, boolean] {
    if (!mapping.inner) return [null, false];
    const { rid, repo, inner } = mapping;
    const target = join(repo.indexRoot, inner);
    const row: Description = { path: target, name: stem(target), where: [rid, ...inner.split("/").slice(0, -1)] };
    const { revision, sha256: digest } = proof ?? {};
    const raw = proof?.path === target && proof.repository === rid ? this.verifiedBytes(mapping, revision, digest) : null;
    if (!raw) return [{ ...row, reader: INDEXED + target }, false];

    const anchor = verifiedAnchor(raw, rawAnchor);
    const fields = [target, revision, digest, ...(anchor ? [anchor] : [])];
    if (anchor) row.source_anchor = anchor;
    const payload = Buffer.from(JSON.stringify(fields));
    const token = payload.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
    return [{ ...row, reader: INDEXED + token + "." + this.signature(payload) }, true];
  }

  readIndexed(reader: string): Readable {
    try {
      if (!reader.startsWith(INDEXED) || reader.length > 24_000) throw new Error("invalid reader");
      const split = reader.lastIndexOf(".");
      const payload = safeBase64(reader.slice(INDEXED.length, split));
      if (!sameDigest(this.signature(payload), reader.slice(split + 1))) throw new Error("invalid signature");
      const [path, revision, digest, anchor] = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
      const mapping = this.mapping(path);
      const raw = mapping && this.verifiedBytes(mapping, revision, digest);
      if (raw) return formatDocument(path, { path, name: stem(path), obsidian: "", revision,
                                             ...(anchor ? { source_anchor: anchor } : {}) }, raw);
    } catch {
      // A malformed or unavailable reference must never fall back to a checkout path.
    }
    throw new IndexedDocumentUnavailable();
  }

  locate(path: string): string | null {
    try {
      const target = realpathSync(absolute(path));
      const root = this.roots.find((candidate) => beneath(target, candidate));
      if (!root || this.mapping(target) || !allowedParts(relativeTo(target, root))) return null;
      return statSync(target).isFile() ? target : null;
    } catch {
      return null;
    }
  }

  describe(target: string): Description {
    const root = this.roots.find((candidate) => beneath(target, candidate))!;
    return { path: target, name: stem(target), where: relativeTo(target, root).split("/").slice(0, -1) };
  }

  private obsidian(path: string): string {
    const extension = extname(path);
    if (!MARKDOWN.has(extension)) return "";
    const vault = this.vaults.find(([folder]) => beneath(path, folder));
    if (!vault) return "";
    const [folder, name] = vault;
    const inner = relativeTo(path, folder).slice(0, -extension.length);
    return `obsidian://open?vault=${encodeComponent(name)}&file=${encodeComponent(inner)}`;
  }

  read(path: string): Readable | null {
    if (path.startsWith(INDEXED)) return this.readIndexed(path);
    if (this.mapping(path)) throw new IndexedDocumentUnavailable();
    const target = this.locate(path);
    if (!target) return null;
    const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return null;
      const raw = Buffer.allocUnsafe(TEXT_LIMIT + 1);
      let offset = 0;
      while (offset < raw.length) {
        const length = readSync(fd, raw, offset, raw.length - offset, null);
        if (!length) break;
        offset += length;
      }
      return formatDocument(target, { ...this.describe(target), obsidian: this.obsidian(target) }, raw.subarray(0, offset));
    } finally {
      closeSync(fd);
    }
  }
}
