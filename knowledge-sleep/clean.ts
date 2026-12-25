/** Last step before text leaves the collector. Secrets go through the exporter's redaction, then contact details. */
import { detectSecrets, redact } from "../agent-sessions-export/redact";

const CONTACT: [RegExp, string][] = [
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]"],
  [/(?<![\w./-])(?:\+?972[-\s]?|0)(?:[23489]|5\d|7\d)[-\s]?\d{3}[-\s]?\d{4}(?![\w-])/g, "[phone]"],
  [/(?<![\w./-])\d{9}(?![\w.-])/g, "[number]"],
];

/** Throws when a secret is still recognisable afterwards. The caller must then drop the whole case. */
export function clean(text: string): string {
  let out = redact(text);
  if (detectSecrets(out).some((f) => !f.secret?.includes("[REDACTED"))) throw new Error("redaction left a secret");
  if (/PRIVATE KEY-----/.test(out)) throw new Error("incomplete private key");
  for (const [re, mark] of CONTACT) out = out.replace(re, mark);
  return out;
}
