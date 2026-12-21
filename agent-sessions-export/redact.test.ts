import { describe, expect, test } from "bun:test";
import { fingerprint, redact, redactJsonText, type Finding } from "./redact";

// ערכים סינתטיים בלבד, נבנים בזמן הריצה
const rnd = (n: number, alphabet = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789") => {
  let x = 1234567, out = "";
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) % 2147483648; out += alphabet[x % alphabet.length]; }
  return out;
};

// היישום שלפני 2026-12-11, להשוואת פלט בבייט
const LEGACY: { name: string; re: RegExp }[] = [
  { name: "cursor",     re: /\bcrsr_[A-Za-z0-9]{16,}/g },
  { name: "openai",     re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/g },
  { name: "anthropic",  re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: "github",     re: /\bgh[pousr]_[A-Za-z0-9]{16,}/g },
  { name: "google",     re: /\bAIza[0-9A-Za-z_-]{20,}/g },
  { name: "slack",      re: /\bxox[baprs]-[0-9A-Za-z-]{10,}/g },
  { name: "aws",        re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "elevenlabs", re: /\b(?:sk_)[a-f0-9]{32,}/g },
  { name: "hf",         re: /\bhf_[A-Za-z0-9]{20,}/g },
  { name: "bearer",     re: /\b[Bb]earer\s+[A-Za-z0-9._-]{24,}/g },
  { name: "pem",        re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
  { name: "json-key",   re: /"(?:api_?[Kk]ey|access_?[Tt]oken|secret|password|passphrase)"\s*:\s*"[^"]{12,}"/g },
];
const legacyRedact = (text: string) => {
  let out = text;
  for (const r of LEGACY) out = out.replace(r.re, (m) => r.name === "json-key"
    ? m.replace(/:\s*"[^"]*"/, ': "[REDACTED]"') : `[REDACTED:${r.name}]`);
  return out;
};

const legacySamples = [
  `export OPENAI_KEY=sk-proj-${rnd(40)}`,
  `curl -H "Authorization: Bearer ${rnd(40)}"`,
  `{"apiKey": "${rnd(30)}", "x": 1}`,
  `git remote set-url origin https://ghp_${rnd(36)}@github.com/a/b`,
  `-----BEGIN OPENSSH PRIVATE KEY-----\n${rnd(64)}\n-----END OPENSSH PRIVATE KEY-----`,
  "plain text without secrets",
];

const newSamples: [string, string][] = [
  [`token github_pat_${rnd(60, "abcdefABCDEF0123456789_")}`, "github-pat"],
  [`bot 123456789:AA${rnd(33)}`, "telegram-bot"],
  [`eyJ${rnd(20)}.eyJ${rnd(30)}.${rnd(30)}`, "jwt"],
  [`TS_AUTHKEY=tskey-auth-${rnd(12)}-${rnd(30)}`, "tailscale"],
  [`access ya29.${rnd(60)}`, "google-oauth"],
  [`//registry.npmjs.org/:_authToken=npm_${rnd(36)}`, "npm"],
  [`export BW_SESSION="${rnd(88, "abcdefABCDEF0123456789+/")}=="`, "bw-session"],
  [`aws_secret_access_key = ${rnd(40, "abcdefABCDEF0123456789/+")}`, "aws-secret"],
  [`postgres://app:${rnd(16)}@db.internal:5432/x`, "url-password"],
  [`curl -x http://x:${rnd(32)}@onecli.incus:10255 https://a`, "url-password"],
  [`rdp+ntlm-password://Studio-Computer\\RDP-User:${rnd(12)}@127.0.0.1:13389`, "url-password"],
  [`sshpass -p ${rnd(12)} ssh host`, "cli-password"],
  [`mytool --password='${rnd(12)}' run`, "cli-password"],
  [`CLOUDFLARE_API_TOKEN=${rnd(40)}`, "env"],
  [`DB_PASSWORD="${rnd(14)}"`, "env"],
  [`aws_access_key_id=ASIA${rnd(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}`, "aws-temp"],
  [`curl -H 'X-Api-Key: ${rnd(32)}' https://api.x`, "http-header"],
  [`curl -H "Authorization: Token ${rnd(30)}" https://api.x`, "http-header"],
  [`curl -H "Authorization: Basic ${rnd(24)}==" https://api.x`, "http-header"],
];

describe("redact", () => {
  test("legacy rules keep byte-identical output", () => {
    for (const s of legacySamples) expect(redact(s)).toBe(legacyRedact(s));
  });

  test("new rules hide the value and report the rule", () => {
    for (const [s, rule] of newSamples) {
      const findings: Finding[] = [];
      const out = redact(s, undefined, findings);
      expect(out).not.toBe(s);
      expect(findings.map((f) => f.rule)).toContain(rule);
      expect(out).toContain(`[REDACTED:${rule}`);
    }
  });

  test("redact(x) == redact(legacyRedact(x)), and is idempotent", () => {
    for (const s of [...legacySamples, ...newSamples.map(([s]) => s)]) {
      expect(redact(legacyRedact(s))).toBe(redact(s));
      expect(redact(redact(s))).toBe(redact(s));
    }
  });

  test("tokens carry a fingerprint, passwords do not", () => {
    const token = `CLOUDFLARE_API_TOKEN=${rnd(40)}`;
    expect(redact(token)).toBe(`CLOUDFLARE_API_TOKEN=[REDACTED:env:${fingerprint(rnd(40))}]`);
    expect(redact(`DB_PASSWORD=${rnd(14)}`)).toBe("DB_PASSWORD=[REDACTED:env]");
    expect(redact(`https://u:${rnd(10)}@h/x`)).toBe("https://u:[REDACTED:url-password]@h/x");
    expect(redact(`Authorization: Basic ${rnd(24)}`)).toBe("Authorization: Basic [REDACTED:http-header]");
    const f: Finding[] = [];
    redact(`X-Api-Key: ${rnd(32)}`, undefined, f);
    expect(f).toEqual([{ rule: "http-header", fingerprint: fingerprint(rnd(32)), label: "X-Api-Key" }]);
  });

  test("references and placeholders are left alone", () => {
    for (const s of [
      "GITHUB_TOKEN=${{ secrets.GITHUB_TOKEN }}",
      "API_TOKEN=$API_TOKEN",
      "SESSIONS_DB_AUTH_TOKEN_FILE=/home/u/.config/token",
      "OPENAI_API_KEY=your_api_key_here",
      "MAX_OUTPUT_TOKENS=32000000",
      "API_SECRET=op://vault/item/field",
      "DB_PASSWORD=<password>",
      "--password $PASS",
      "https://user@host/path",
      "see https://example.com:8080/x@y",
      'GH_TOKEN=os.environ.get("GH_TOKEN")',
      "CLIENT_PASSWORD=self.CLIENT_SECRET;",
      'GEMINI_API_KEY=\\$(cat ~/.k)',
      "HETZNER_API_KEY=HETZNER_API_KEY_FROM_VAULT",
      "Authorization: Bearer $TOKEN",
      "Ready on http://127.0.0.1:4003:7@@@DONE@@@",
      "reverse:http://{LOOPBACK}:8080@9000",
      String.raw`re.fullmatch(r'reverse:http://127\.0\.0\.1:(\d+)@(\d+)', arg)`,
      "DATABASE_URL: postgresql://${POSTGRES_USER:-onecli}:x@postgres:5432/db",
      "ftp://alice:s3cr3tpw@files.example/?x",
      "wss://fixture-user:abcdef123@gateway.example:443",
      "https://user:pw12345@host.test/file",
      "export HTTPS_PROXY=http://username:password@proxy.example.com:8080",
      "METHOD_TOKEN=0x0600009B TYPE_TOKEN=0x02000011",
      "const ACCESS_TOKEN_REFRESH_BUFFER_MS = 60_000_000;",
      "AGENT_KEY_SECRET_PREFIX = 'ocli_agent_'",
      "ARG_NO_ASK_PASSWORD = 0x100,",
      "const H = Schema.Struct({ authorization: Schema.String, dpop: x });",
      '"quota-exhausted": TriangleAlertIcon, authorization: TriangleAlertIcon, }',
      "usage: tail.py [-h] [--password PASSWORD] [--interval INTERVAL]",
      "-p, --password string   password for the Apple ID (required)",
      "-p PASSWORD, --password=PASSWORD  use password to access server",
    ]) expect(redact(s)).toBe(s);
    // ועדיין נתפסים: סיסמה אמיתית בשורת פקודה, וכותרת עם טוקן
    expect(redact("tool --password hunter2xyz --once")).not.toContain("hunter2xyz");
    expect(redact("Authorization: Basic dXNlcjpwYXNzd29yZDE=")).not.toContain("dXNlcjpwYXNzd29yZDE");
    expect(redact("X-Api-Key: ab12cd34ef56gh78")).not.toContain("ab12cd34ef56gh78");
  });
});


test("structured redaction preserves JSON escaping and nested values", () => {
  const credential = "sk-proj-" + rnd(40);
  const payload = { tool: [{ output: 'quoted "value"\n ' + credential, count: 2 }] };
  const clean = redactJsonText(JSON.stringify(payload));
  expect(clean).not.toBeNull();
  expect(clean).not.toContain(credential);
  expect(JSON.parse(clean!)).toEqual({
    tool: [{ output: redact(payload.tool[0].output), count: 2 }],
  });
});
