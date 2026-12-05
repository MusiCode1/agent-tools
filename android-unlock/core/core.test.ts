import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  patternGridFromDump, patternPoints, buildPatternGesture,
  buildTextEntry, parsePatternDigits, raiseBouncerScript, readPatternDump, BOUNCER_SWIPE_STARTS,
} from "./bouncer";
import { parseRecon, parseScreenSize } from "./recon";
import { resolveCredentialType } from "./credential";
import { applySerialOverride, buildAdbConnect, buildInvocation, chooseWrap } from "./transport";

const screen = { width: 1272, height: 2772 };
const colorOSDump = `<hierarchy rotation="0">
  <node resource-id="com.android.systemui:id/keyguard_bouncer_container" bounds="[0,0][1272,2772]">
    <node resource-id="com.android.systemui:id/oplusos_kgd_security_pattern_view" content-desc="Pattern" bounds="[0,0][1272,2772]">
      <node resource-id="com.android.systemui:id/colorLockPatternView" bounds="[90,1253][1182,2233]" />
    </node>
  </node>
</hierarchy>`;

test("patternGridFromDump — רשת ColorOS מתוך שלושה מועמדים", () => {
  const result = patternGridFromDump(colorOSDump, screen);
  expect(result.bounds).toEqual([90, 1253, 1182, 2233]);
  expect(result.candidates.map(({ id, bounds }) => [id.split("/").at(-1), bounds])).toEqual([
    ["keyguard_bouncer_container", [0, 0, 1272, 2772]],
    ["oplusos_kgd_security_pattern_view", [0, 0, 1272, 2772]],
    ["colorLockPatternView", [90, 1253, 1182, 2233]],
  ]);
});

test("patternGridFromDump — מעדיף מזהה רשת על class מוכר", () => {
  const generic = '<node class="com.android.internal.widget.LockPatternView" bounds="[10,100][300,500]" />';
  const stock = '<node resource-id="com.android.systemui:id/lockPatternView" bounds="[273,992][926,1645]" />';
  expect(patternGridFromDump(generic, screen).bounds).toEqual([10, 100, 300, 500]);
  expect(patternGridFromDump(generic + stock, screen).bounds).toEqual([273, 992, 926, 1645]);
});

test("patternGridFromDump — תיאור בלבד מופיע באבחון ואינו מאמת רשת", () => {
  const xml = '<node resource-id="x" content-desc="אזור תבנית" bounds="[10,10][400,400]" />';
  const result = patternGridFromDump(xml, screen);
  expect(result.bounds).toBeNull();
  expect(result.candidates).toMatchObject([{ id: "x", bounds: [10, 10, 400, 400] }]);
});

test.each(["[0,0][1272,2772]", "[10,20][1262,2752]", "[0,1][1273,2000]", "[20,10][20,400]"])(
  "patternGridFromDump — פוסל גבולות לא תקינים %s גם עם מזהה מוכר",
  (bounds) => {
    const result = patternGridFromDump(`<node resource-id="x:id/lockPatternView" bounds="${bounds}" />`, screen);
    expect(result.bounds).toBeNull();
    expect(result.bouncerVisible).toBe(true);
    expect(result.candidates).toHaveLength(1);
  },
);

test("patternGridFromDump — דוחה שתי רשתות מובהקות עם גבולות שונים", () => {
  const xml = '<node resource-id="x:id/lockPatternView" bounds="[10,100][300,500]" />'
    + '<node resource-id="x:id/colorLockPatternView" bounds="[40,700][500,1000]" />';
  expect(patternGridFromDump(xml, screen)).toMatchObject({ bounds: null, bouncerVisible: true });
});

test("patternGridFromDump — מכולת bouncer לבדה מאפשרת לנסות החלקה", () => {
  const xml = '<node resource-id="x:id/keyguard_bouncer_container" bounds="[0,0][1272,2772]" />';
  expect(patternGridFromDump(xml, screen)).toMatchObject({ bounds: null, bouncerVisible: false });
});

test("readPatternDump — מבדיל בין dump לכשל או היעדר קובץ", () => {
  expect(readPatternDump(colorOSDump, 0)).toEqual(colorOSDump);
  expect(() => readPatternDump(colorOSDump, 137)).toThrow(/UiAutomation.*agent-device/);
  expect(() => readPatternDump("", 0)).toThrow(/UiAutomation.*agent-device/);
  expect(() => readPatternDump('<hierarchy rotation="0">', 0)).toThrow(/XML/);
});

test("raiseBouncerScript — מרכז המסך, 97% עד 30% במשך 300ms", () => {
  expect(raiseBouncerScript(screen)).toBe("input swipe 636 2688 636 831 300\nsleep 0.9\n");
  expect(raiseBouncerScript({ width: 800, height: 1200 })).toContain("input swipe 400 1164 400 360 300");
  expect(new Set(BOUNCER_SWIPE_STARTS.map((start) => raiseBouncerScript(screen, start))).size).toBe(3);
});

test("patternPoints — פינות ומרכז נכונים", () => {
  const p = patternPoints([273, 992, 926, 1645]); // תא ≈ 217.67
  expect(p[1]).toEqual([381, 1100]); // שמאל-עליון
  expect(p[5]).toEqual([599, 1318]); // מרכז
  expect(p[9]).toEqual([817, 1536]); // ימין-תחתון
});

test("parsePatternDigits — מסנן לא-ספרות", () => {
  expect(parsePatternDigits("1-2-3-6")).toEqual([1, 2, 3, 6]);
});

test("buildPatternGesture — DOWN, MOVE…, UP", () => {
  const pts = patternPoints([0, 0, 300, 300]);
  const g = buildPatternGesture(pts, [1, 2, 3]);
  expect(g[0]).toMatch(/^input motionevent DOWN /);
  expect(g.filter((l) => l.startsWith("input motionevent MOVE")).length).toBe(2);
  expect(g.at(-1)).toMatch(/^input motionevent UP /);
});

test("buildTextEntry — רווח → %s + Enter", () => {
  expect(buildTextEntry("a b")).toEqual([
    "input text 'a%sb'", "sleep 0.3", "input keyevent KEYCODE_ENTER",
  ]);
});

test("parseRecon — keyguard/call/size/top", () => {
  const out = "KG=isKeyguardShowing=true\nCALL=mCallState=0\nSIZE=1200x1920\nTOP=topResumedActivity=foo\n";
  expect(parseRecon(out)).toEqual({ keyguard: true, call: false, size: "1200x1920", top: "topResumedActivity=foo" });
});

test("parseRecon — שיחה פעילה", () => {
  expect(parseRecon("CALL=mCallState=2\n").call).toBe(true);
});

test("parseRecon — מצב keyguard לא ידוע ושגיאת גודל מסך", () => {
  expect(parseRecon("KG=\nSIZE=\n").keyguard).toBeNull();
  expect(parseRecon("KG=isKeyguardShowing=false\n").keyguard).toBe(false);
  expect(parseScreenSize("1272x2772")).toEqual(screen);
  expect(parseScreenSize("0x2772")).toBeNull();
  expect(parseScreenSize("")).toBeNull();
});

test("resolveCredentialType — זיהוי אוטומטי לפי עדיפות", () => {
  expect(resolveCredentialType({ "screen-lock-pattern": "1236" })).toEqual({ type: "pattern", value: "1236" });
  expect(resolveCredentialType({ "screen-lock-pin": "4721" })).toEqual({ type: "pin", value: "4721" });
});

test("resolveCredentialType — סוג מפורש חסר ⇒ שגיאה", () => {
  expect(() => resolveCredentialType({ "screen-lock-pin": "1" }, "pattern")).toThrow();
});

test.each([
  ["pattern", "1478"], ["pin", "4721"], ["password", "example phrase"],
] as const)("resolveCredentialType — מקבל את השדה החלופי %s גם בסוג מפורש", (type, value) => {
  const fields = { [type]: value };
  expect(resolveCredentialType(fields)).toEqual({ type, value });
  expect(resolveCredentialType(fields, type)).toEqual({ type, value });
});

test("resolveCredentialType — מעדיף screen-lock- בבחירה אוטומטית ובסוג מפורש", () => {
  expect(resolveCredentialType({ pattern: "1478", "screen-lock-pin": "4721" }))
    .toEqual({ type: "pin", value: "4721" });
  expect(resolveCredentialType({ pattern: "1478", "screen-lock-pattern": "1236" }, "pattern"))
    .toEqual({ type: "pattern", value: "1236" });
  expect(resolveCredentialType({ "screen-lock-pin": "", pin: "4721" })).toEqual({ type: "pin", value: "4721" });
});

test("chooseWrap — auto/root/rish/none", () => {
  expect(chooseWrap({ root: true, rish: false }, "auto")).toBe("su -c");
  expect(chooseWrap({ root: false, rish: true }, "auto")).toBe("$HOME/rish -c");
  expect(chooseWrap({ root: false, rish: false }, "auto")).toBe("");
  expect(chooseWrap({ root: false, rish: false }, "rish")).toBe("$HOME/rish -c");
});

test("buildInvocation — ssh", () => {
  expect(buildInvocation("liam-tablet", { ssh: "liam-tablet" }, "su -c")).toEqual([
    "ssh", "-o", "ConnectTimeout=12", "liam-tablet", "su -c sh",
  ]);
});

test("buildInvocation — adb ישיר", () => {
  expect(buildInvocation("d", { adb: { serial: "1.2.3.4:5555" } }, "", "adb")).toEqual([
    "adb", "-s", "1.2.3.4:5555", "shell", "sh",
  ]);
});

test("buildInvocation — adb דרך proxmox pct", () => {
  expect(buildInvocation("d", { adb: { serial: "1.2.3.4:5555", sshHost: "proxmox-remote", ct: 115 } }, "su -c", "adb")).toEqual([
    "ssh", "-o", "ConnectTimeout=12", "proxmox-remote", "pct exec 115 -- adb -s 1.2.3.4:5555 shell su -c sh",
  ]);
});

test("buildAdbConnect — adb עם IP ⇒ adb connect", () => {
  expect(buildAdbConnect({ adb: { serial: "10.32.0.11:5555" } }, "adb")).toEqual(["adb", "connect", "10.32.0.11:5555"]);
});

test("buildAdbConnect — ssh ⇒ null", () => {
  expect(buildAdbConnect({ ssh: "x" }, "ssh")).toBeNull();
});

test("buildAdbConnect — דרך מארח", () => {
  expect(buildAdbConnect({ adb: { serial: "1.2.3.4:5555", sshHost: "proxmox-remote" } }, "adb"))
    .toEqual(["ssh", "-o", "ConnectTimeout=12", "proxmox-remote", "adb connect 1.2.3.4:5555"]);
});

test("applySerialOverride — מעדכן את היעד ושומר את מסלול התעבורה הרשום", () => {
  const profile = { adb: { serial: "device-usb", sshHost: "adb.example", ct: 115 } };
  const updated = applySerialOverride(profile, "192.0.2.1:5555");
  expect(buildAdbConnect(updated, "adb")?.at(-1)).toBe("pct exec 115 -- adb connect 192.0.2.1:5555");
  expect(buildInvocation("device", updated, "", "adb").at(-1)).toBe("pct exec 115 -- adb -s 192.0.2.1:5555 shell sh");
  expect(profile.adb.serial).toBe("device-usb");
  expect(() => applySerialOverride(profile, "device usb")).toThrow(/--serial/);
});

// Exercise the actual CLI with a fake adb first on PATH. The fake records only
// operation names and never forwards commands to a real device.
function runWithFakeAdb(mode: string, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "android-unlock-test-"));
  const trace = join(dir, "trace");
  try {
    writeFileSync(join(dir, "adb"), `#!/bin/sh
if [ "$1" = connect ]; then
  echo "connect $2" >> "$FAKE_TRACE"
  exit 0
fi
script=$(cat)
case "$script" in
  *'su -c id'*) echo 'RISH=no' ;;
  *'dumpsys window'*) printf 'KG=isKeyguardShowing=true\\nSIZE=1272x2772\\n' ;;
  *'uiautomator dump'*)
    echo dump >> "$FAKE_TRACE"
    case "$FAKE_MODE" in
      busy) exit 137 ;;
      uncertain) echo '<hierarchy><node resource-id="x:id/oplusos_kgd_security_pattern_view" bounds="[0,0][1272,2772]" /></hierarchy>' ;;
      retry)
        if [ "$(grep -c '^swipe$' "$FAKE_TRACE")" -lt 2 ]; then echo '<hierarchy></hierarchy>'; else echo "$FAKE_XML"; fi ;;
      *) echo "$FAKE_XML" ;;
    esac ;;
  *'input swipe'*) echo swipe >> "$FAKE_TRACE" ;;
  *'input motionevent DOWN'*) echo gesture >> "$FAKE_TRACE" ;;
  *'locksettings verify'*) echo verify >> "$FAKE_TRACE" ;;
  *'locksettings clear'*) echo clear >> "$FAKE_TRACE" ;;
esac
`, { mode: 0o700 });
    const cli = fileURLToPath(new URL("../android-unlock.ts", import.meta.url));
    const run = Bun.spawnSync([process.execPath, cli, "test-device", "--serial", "192.0.2.10:5555", ...args], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_TRACE: trace, FAKE_MODE: mode, FAKE_XML: colorOSDump },
    });
    return { exitCode: run.exitCode, stderr: run.stderr.toString(), trace: readFileSync(trace, "utf8").trim().split("\n") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("CLI — dry-run חוזר על החלקה עד לזיהוי רשת ומדלג על הזנה", () => {
  const result = runWithFakeAdb("retry", "--dry-run", "--remove-lock");
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain("bounds=[90,1253,1182,2233]");
  expect(result.trace).toEqual(["connect 192.0.2.10:5555", "dump", "swipe", "dump", "swipe", "dump"]);
});

test("CLI — כשה-keyguard נשאר מוצג עוצר אחרי מחווה אחת", () => {
  const result = runWithFakeAdb("locked", "--pattern", "1478");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("לא אומת לאחר ניסיון אחד");
  expect(result.trace).toEqual(["connect 192.0.2.10:5555", "dump", "gesture"]);
});

test("CLI — dump שנקטע או מכולה בגודל מסך עוצרים לפני מחווה", () => {
  const busy = runWithFakeAdb("busy", "--pattern", "1478");
  expect(busy.exitCode).toBe(1);
  expect(busy.stderr).toMatch(/137.*UiAutomation/);
  expect(busy.trace).toEqual(["connect 192.0.2.10:5555", "dump"]);
  const uncertain = runWithFakeAdb("uncertain", "--pattern", "1478");
  expect(uncertain.exitCode).toBe(1);
  expect(uncertain.stderr).toContain("oplusos_kgd_security_pattern_view [0,0,1272,2772]");
  expect(uncertain.trace).toEqual(["connect 192.0.2.10:5555", "dump"]);
});
