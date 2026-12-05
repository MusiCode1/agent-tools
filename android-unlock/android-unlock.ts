#!/usr/bin/env bun
// android-unlock — הזנת תבנית/PIN/סיסמה למכשיר אנדרואיד מרוחק (SSH או ADB).
// Functional core (core/) / imperative shell (shell/): ה-entry מתזמר — ה-shell
// קורא ל-core לבניית סקריפטים ולפרסור פלט, ומריץ אותם על המכשיר.
import { parseArgs } from "node:util";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  buildPatternGesture, buildTextEntry, parsePatternDigits,
  BOUNCER_SWIPE_STARTS, WAKE_SCREEN_SCRIPT, patternDumpScript, patternGridFromDump,
  patternPoints, raiseBouncerScript, readPatternDump, type ScreenSize,
} from "./core/bouncer";
import { parseRecon, parseScreenSize, reconScript } from "./core/recon";
import { CRED_TYPES, resolveCredentialType, type CredType } from "./core/credential";
import { parseRegistry, type Registry } from "./core/schema";
import { applySerialOverride, type DeviceProfile, type Transport, type Via } from "./core/transport";
import { Device } from "./shell/exec";
import { bwItemFields, bwUnlocked } from "./shell/bitwarden";
import { promptHidden } from "./shell/prompt";

const ASK = "\0ASK"; // דגל-סוג ללא ערך ⇒ הקלדה מוסתרת
const HERE = dirname(fileURLToPath(import.meta.url));

function log(msg: string) { process.stderr.write(msg + "\n"); }
function die(msg: string): never { log("✗ " + msg); process.exit(1); }

/** דגל-קרדנציאל יכול לבוא עם ערך או לבד (⇒ הקלדה מוסתרת). parseArgs אינו
 *  תומך ב-optional-value, לכן מזריקים סַמָּן לפני הפרסור. */
function preprocess(argv: string[]): string[] {
  const creds = new Set(["--pattern", "--pin", "--password"]);
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (creds.has(a)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) out.push(`${a}=${ASK}`);
      else out.push(a);
    } else {
      out.push(a);
    }
  }
  return out;
}

function loadRegistry(filename: string): Registry {
  const path = join(HERE, filename);
  return existsSync(path) ? parseRegistry(readFileSync(path, "utf8")) : {};
}

async function resolveCredential(
  values: Record<string, unknown>, name: string, profile: DeviceProfile,
): Promise<{ type: CredType; value: string; source: string }> {
  for (const t of CRED_TYPES) {
    const v = values[t] as string | undefined;
    if (v !== undefined) {
      const val = v === ASK ? await promptHidden(`${t} ל-${name} (מוסתר): `) : v;
      if (!val) die("לא הוזן קרדנציאל");
      return { type: t, value: val, source: "direct" };
    }
  }
  if (!bwUnlocked()) {
    die("כספת ביטוורדן נעולה. הרץ בטרמינל שלך: bw-mcp-unlock (כלל 120), " +
        "או העבר קוד ישיר עם --pattern/--pin/--password.");
  }
  const fields = bwItemFields(profile.bw_item ?? name);
  const r = resolveCredentialType(fields, values.type as CredType | undefined);
  return { ...r, source: "bitwarden" };
}

function verifyCredential(dev: Device, cred: string): boolean {
  const out = dev.sh(`locksettings verify --old '${cred}'\n`, { asRoot: true });
  dev.cleanLogcat();
  return out.includes("verified successfully");
}

function removeLock(dev: Device, cred: string): boolean {
  const out = dev.sh(`locksettings clear --old '${cred}'\n`, { asRoot: true });
  dev.cleanLogcat();
  const chk = dev.sh(
    "locksettings get-disabled 2>/dev/null; dumpsys lock_settings 2>/dev/null | grep -m1 CredentialType\n",
    { asRoot: true },
  );
  return chk.includes("NONE") || /success/i.test(out);
}

function findPatternGrid(dev: Device, screen: ScreenSize) {
  const candidates = new Set<string>();
  function readGrid() {
    const { stdout, exitCode } = dev.shResult(patternDumpScript());
    const result = patternGridFromDump(readPatternDump(stdout, exitCode), screen);
    for (const { id, bounds } of result.candidates) candidates.add(`${id} [${bounds?.join(",") ?? "?"}]`);
    return result;
  }

  dev.sh(WAKE_SCREEN_SCRIPT);
  let grid = readGrid();
  for (const start of BOUNCER_SWIPE_STARTS) {
    if (grid.bounds || grid.bouncerVisible) break;
    dev.sh(raiseBouncerScript(screen, start));
    grid = readGrid();
  }
  if (!grid.bounds) die(`לא נמצאה רשת תבנית ודאית. מועמדים וגבולות: ${[...candidates].join("; ") || "אין"}`);
  return grid.bounds;
}

async function main() {
  const { values, positionals } = parseArgs({
    args: preprocess(process.argv.slice(2)),
    allowPositionals: true,
    options: {
      type: { type: "string" },
      ssh: { type: "string" },
      via: { type: "string" },
      "bw-item": { type: "string" },
      transport: { type: "string" },
      serial: { type: "string" },
      pattern: { type: "string" },
      pin: { type: "string" },
      password: { type: "string" },
      "no-verify": { type: "boolean" },
      "remove-lock": { type: "boolean" },
      force: { type: "boolean" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help || positionals.length === 0) {
    log("שימוש: android-unlock <device> [--type pattern|pin|password] [--pattern [VAL]] "
      + "[--pin [VAL]] [--password [VAL]] [--ssh ALIAS] [--via auto|root|rish|none] "
      + "[--transport ssh|adb] [--serial IP:PORT] [--bw-item NAME] [--no-verify] [--force] [--dry-run] [--remove-lock]");
    process.exit(values.help ? 0 : 1);
  }

  const name = positionals[0];
  const localProfile = loadRegistry("devices.local.json")[name];
  let profile: DeviceProfile = { ...loadRegistry("devices.json")[name], ...localProfile };
  if (values.ssh) profile.ssh = values.ssh;
  if (values["bw-item"]) profile.bw_item = values["bw-item"];
  if (values.transport !== undefined && values.transport !== "adb" && values.transport !== "ssh") {
    die("--transport חייב להיות ssh או adb");
  }
  if (values.serial !== undefined) {
    if (values.transport === "ssh") die("--serial מיועד לתעבורת adb");
    profile = applySerialOverride(profile, values.serial);
  }
  const transport: Transport = values.transport ?? (values.serial ? "adb" : profile.transport ?? "ssh");
  profile.via = (values.via as Via | undefined) ?? (transport === "adb" ? profile.adb?.via : undefined) ?? profile.via;

  const requestedType = values.type as CredType | undefined;
  if (requestedType && !CRED_TYPES.includes(requestedType)) die("--type חייב להיות pattern, pin או password");
  const dry = Boolean(values["dry-run"]);
  const credential = dry ? null : await resolveCredential(values, name, profile);
  const type = credential?.type ?? CRED_TYPES.find((t) => values[t] !== undefined) ?? requestedType ?? "pattern";
  log(`מכשיר: ${name}  ·  transport=${transport}  ·  סוג=${type}  ·  מקור=${credential?.source ?? "dry-run"}`);

  const dev = new Device(name, profile, transport);
  dev.detect();
  log(`  root=${dev.root ? "כן" : "לא"}  wrap=${dev.wrap || "ללא"}`);

  const st = parseRecon(dev.sh(reconScript()));
  if (st.keyguard === null) die("מצב ה-keyguard לא זוהה. בדוק חיבור והרשאות.");
  log(`  keyguard=${st.keyguard ? "מוצג" : "מבוטל"}  call=${st.call ? "פעילה" : "אין"}  size=${st.size}  top=${st.top}`);

  if (st.call && !values.force) die("שיחה פעילה על המכשיר — לא מזריק קלט עיוור. סיים שיחה או --force.");
  if (!st.keyguard && !values["remove-lock"]) { log("✓ המכשיר כבר פתוח (keyguard מבוטל)."); return; }
  if (!dry && values["remove-lock"] && !dev.root) die("--remove-lock דורש root ואין גישת root.");

  const screen = parseScreenSize(st.size);
  let gesture: string[] | undefined;
  if (st.keyguard) {
    if (!screen) die("גודל המסך לא זוהה. עצירה לפני שליחת קלט.");
    if (type === "pattern") {
      const digits = credential ? parsePatternDigits(credential.value) : [];
      if (credential && digits.length < 4) die("תבנית קצרה מ-4 נקודות — כנראה ערך שגוי");
      const bounds = findPatternGrid(dev, screen);
      log(`  רשת: bounds=[${bounds.join(",")}]`);
      if (credential) gesture = buildPatternGesture(patternPoints(bounds), digits);
    } else if (credential) {
      gesture = buildTextEntry(credential.value);
    } else {
      dev.sh(WAKE_SCREEN_SCRIPT + raiseBouncerScript(screen));
    }
  }

  if (!credential) {
    log("✓ dry-run הושלם (לא הוזרק קרדנציאל).");
    return;
  }
  const { value: cred, source } = credential;
  if (dev.root && !values["no-verify"]) {
    if (verifyCredential(dev, cred)) log("  ✓ הקרדנציאל אומת מול locksettings");
    else die(`הקרדנציאל (${source}) לא עבר verify על המכשיר — עצירה לפני הזרקה (סכנת נעילת-השהיה).`);
  }

  if (gesture) {
    if (type !== "pattern" && screen) dev.sh(WAKE_SCREEN_SCRIPT + raiseBouncerScript(screen));
    dev.sh(gesture.join("\n") + "\n");
    await Bun.sleep(1000);
    dev.cleanLogcat();
    const st2 = parseRecon(dev.sh(reconScript()));
    if (st2.keyguard !== false) die("ביטול ה-keyguard לא אומת לאחר ניסיון אחד. בדוק את מצב המכשיר ואת סוג הנעילה.");
    log(`✓ נפתח — keyguard מבוטל, top=${st2.top}`);
  }

  if (values["remove-lock"]) {
    if (removeLock(dev, cred)) log("✓ הנעילה הוסרה (locksettings clear).");
    else die("ניסיון remove-lock לא אומת כהצלחה — בדוק ידנית.");
  }
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
