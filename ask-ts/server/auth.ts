import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SOURCES, type AccessConfig, type ClientConfig, type Source } from "./config";

const PAIR_SECONDS = 24 * 3600;
const DEVICE_SECONDS = 400 * 24 * 3600;
const COOKIE = "ask_web";

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sameDigest(left: string, right: string): boolean {
  if (!/^[\da-f]{64}$/.test(left) || !/^[\da-f]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

export function sign(key: Buffer, value: string): string {
  return createHmac("sha256", key).update(value).digest("hex");
}

function privateWrite(path: string, data: string): void {
  writeFileSync(path, data, { mode: 0o600, flag: "wx" });
}

export function signingKey(dir: string): Buffer {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "key");
  try {
    privateWrite(path, randomBytes(32).toString("hex"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const key = readFileSync(path, "utf8").trim();
  if (!key) throw new Error("empty signing key");
  return Buffer.from(key);
}

export function createToken(path: string): string {
  const token = randomBytes(32).toString("base64url");
  privateWrite(path, token + "\n");
  return sha256(token);
}

export function newPairCode(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const code = randomBytes(18).toString("base64url");
  const temporary = join(dir, ".pair-" + randomBytes(12).toString("hex"));
  privateWrite(temporary, JSON.stringify({
    hash: sha256(code), expires: Math.floor(Date.now() / 1000) + PAIR_SECONDS,
  }));
  try {
    renameSync(temporary, join(dir, "pair.json"));
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
  return code;
}

export function pairCodeValid(dir: string, code: unknown): boolean {
  if (typeof code !== "string" || !code) return false;
  try {
    const saved = JSON.parse(readFileSync(join(dir, "pair.json"), "utf8"));
    return typeof saved.expires === "number" && saved.expires > Date.now() / 1000 &&
      typeof saved.hash === "string" && sameDigest(saved.hash, sha256(code));
  } catch {
    return false;
  }
}

export function deviceCookie(key: Buffer): string {
  const value = `${Math.floor(Date.now() / 1000) + DEVICE_SECONDS}.${randomBytes(8).toString("hex")}`;
  return `${COOKIE}=${value}.${sign(key, value)}; Path=/; Max-Age=${DEVICE_SECONDS}; HttpOnly; SameSite=Lax`;
}

export function isDevice(key: Buffer, cookies: string): boolean {
  // Cookie values issued here contain no whitespace, quoting or percent escapes.
  const match = /(?:^|;\s*)ask_web=([^;\s]*)/.exec(cookies);
  if (!match) return false;
  const separator = match[1].lastIndexOf(".");
  const value = match[1].slice(0, separator);
  const digest = match[1].slice(separator + 1);
  const expires = value.split(".", 1)[0];
  return separator > 0 && /^\d+$/.test(expires) && Number(expires) > Date.now() / 1000 &&
    sameDigest(digest, sign(key, value));
}

interface Client {
  sha256: string;
  sources: Source[] | null;
}

export class Clients {
  readonly entries: Client[];

  constructor(entries: ClientConfig[]) {
    this.entries = entries.map((entry) => ({
      sha256: entry.sha256.toLowerCase(), sources: entry.sources?.filter((s) => SOURCES.includes(s)) ?? null,
    }));
  }

  find(header: string): Client | undefined {
    if (!header.startsWith("Bearer ")) return;
    const token = header.slice("Bearer ".length).trim();
    if (!token) return;
    const digest = sha256(token);
    let found: Client | undefined;
    for (const entry of this.entries) {
      if (sameDigest(entry.sha256, digest)) found = entry;
    }
    return found;
  }
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export class Access {
  private readonly issuer: string;
  private readonly emails: Set<string>;
  private keys = new Map<string, KeyObject>();
  private expiresAt = 0;
  private load?: Promise<void>;
  private lastMissRefresh = 0;

  constructor(private readonly config: AccessConfig, private readonly fetchKeys: Fetcher = fetch) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(config.team)) throw new Error("invalid Access team");
    this.issuer = `https://${config.team}.cloudflareaccess.com`;
    this.emails = new Set(config.emails.map((email) => email.toLowerCase()));
  }

  private async refresh(): Promise<void> {
    if (!this.load) {
      this.load = (async () => {
        const response = await this.fetchKeys(this.issuer + "/cdn-cgi/access/certs", {
          redirect: "error", signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error("Access keys unavailable");
        const { keys } = await response.json() as { keys: Array<JsonWebKey & { kid?: string }> };
        const next = new Map<string, KeyObject>();
        for (const key of keys) {
          if (key.kid && key.kty === "RSA" && (!key.use || key.use === "sig") &&
              (!key.alg || key.alg === "RS256")) {
            next.set(key.kid, createPublicKey({ format: "jwk", key }));
          }
        }
        this.keys = next;
        this.expiresAt = Date.now() + 3_600_000;
      })().finally(() => { this.load = undefined; });
    }
    return this.load;
  }

  async allows(token: string): Promise<boolean> {
    if (!token || token.length > 16_384) return false;
    const parts = token.split(".");
    if (parts.length !== 3 || !parts.every((part) => /^[\w-]+$/.test(part))) return false;
    try {
      const [encodedHeader, encodedClaims, signature] = parts;
      const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8"));
      if (header?.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) return false;
      const claims = JSON.parse(Buffer.from(encodedClaims, "base64url").toString("utf8"));
      const now = Date.now() / 1000;
      const audiences: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (claims.iss !== this.issuer || !audiences.every((aud) => typeof aud === "string") ||
          !audiences.includes(this.config.aud) || typeof claims.exp !== "number" ||
          !Number.isFinite(claims.exp) || claims.exp <= now ||
          (claims.iat !== undefined && (typeof claims.iat !== "number" || claims.iat > now)) ||
          (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > now)) ||
          typeof claims.email !== "string" || !claims.email || !this.emails.has(claims.email.toLowerCase())) return false;

      if (Date.now() >= this.expiresAt) await this.refresh();
      // Key rotations may add an unseen kid before the cache expires.
      if (!this.keys.has(header.kid) && Date.now() - this.lastMissRefresh >= 60_000) {
        this.lastMissRefresh = Date.now();
        await this.refresh();
      }
      const key = this.keys.get(header.kid);
      return key !== undefined && verify("RSA-SHA256", Buffer.from(encodedHeader + "." + encodedClaims),
                                        key, Buffer.from(signature, "base64url"));
    } catch {
      return false;
    }
  }
}
