// core/bouncer — מתמטיקת רשת-התבנית ובניית סקריפטי-הזרקה. טהור.

export type Bounds = [number, number, number, number];

export interface ScreenSize { width: number; height: number }

const GRID_IDS = new Set(["lockPatternView", "colorLockPatternView"]);
const BOUNCER_IDS = new Set(["keyguard_bouncer_container", "oplusos_kgd_security_pattern_view"]);

type PatternCandidate = { id: string; bounds: Bounds | null; priority: number };

/** A valid dump and a verified pattern grid are separate conditions. */
export function patternGridFromDump(
  xml: string, screen: ScreenSize,
): { bounds: Bounds | null; candidates: PatternCandidate[]; bouncerVisible: boolean } {
  const candidates: PatternCandidate[] = [];
  let bouncerVisible = false;
  for (const [node] of xml.matchAll(/<node\b[^>]*>/g)) {
    const resourceId = /\bresource-id="([^"]*)"/.exec(node)?.[1] ?? "";
    const id = resourceId.split("/").at(-1) ?? "";
    const nodeClass = /\bclass="([^"]*)"/.exec(node)?.[1] ?? "";
    const desc = /\bcontent-desc="([^"]*)"/.exec(node)?.[1] ?? "";
    const priority = GRID_IDS.has(id) ? 2 : /(?:^|\.)\w*LockPatternView$/i.test(nodeClass) ? 1 : 0;
    if (!priority && !BOUNCER_IDS.has(id) && !/pattern|תבנית/i.test(desc)) continue;

    const match = /\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
    const bounds: Bounds | null = match
      ? [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])]
      : null;
    candidates.push({ id: resourceId || nodeClass || "(ללא מזהה)", bounds, priority });
    // The generic container can exist before the credential view opens.
    if (priority || id === "oplusos_kgd_security_pattern_view") bouncerVisible = true;
  }

  const usable = candidates.filter(({ priority, bounds }) => {
    if (!priority || !bounds) return false;
    const [left, top, right, bottom] = bounds;
    return left < right && top < bottom && right <= screen.width && bottom <= screen.height
      && !(right - left >= 0.9 * screen.width && bottom - top >= 0.9 * screen.height);
  });
  const bestPriority = Math.max(0, ...usable.map(({ priority }) => priority));
  const best = usable.filter(({ priority }) => priority === bestPriority);
  const bounds = best[0]?.bounds ?? null;
  const unambiguous = bounds && best.every((candidate) => candidate.bounds?.join(",") === bounds.join(","));
  return { bounds: unambiguous ? bounds : null, candidates, bouncerVisible };
}

export function patternDumpScript(): string {
  return [
    'dump_dir=$(mktemp -d /data/local/tmp/android-unlock.XXXXXX) || exit 1',
    `trap 'rm -rf "$dump_dir"' EXIT`,
    'uiautomator dump "$dump_dir/window.xml" >/dev/null || exit $?',
    'test -s "$dump_dir/window.xml" || exit 1',
    'cat "$dump_dir/window.xml"',
  ].join("\n") + "\n";
}

export function readPatternDump(stdout: string, exitCode: number): string {
  if (exitCode !== 0 || !/<hierarchy(?:\s[^>]*)?>[\s\S]*<\/hierarchy>\s*$/.test(stdout)) {
    throw new Error(`uiautomator dump נכשל או לא הפיק XML תקין (קוד יציאה ${exitCode}). `
      + "ייתכן ש-UiAutomation תפוס על ידי כלי אחר, למשל agent-device. סגור אותו ונסה שוב.");
  }
  return stdout;
}

/** 9 מרכזי-התאים לפי מספור לוח-מקשים (1=שמאל-עליון). truncation כמו int() בפייתון. */
export function patternPoints(b: Bounds): Record<number, [number, number]> {
  const [L, T, R, B] = b;
  const w = (R - L) / 3, h = (B - T) / 3;
  const pts: Record<number, [number, number]> = {};
  for (let d = 1; d <= 9; d++) {
    const i = d - 1, c = i % 3, r = Math.floor(i / 3);
    pts[d] = [Math.trunc(L + (c + 0.5) * w), Math.trunc(T + (r + 0.5) * h)];
  }
  return pts;
}

export function parsePatternDigits(cred: string): number[] {
  return [...cred].filter((c) => c >= "1" && c <= "9").map(Number);
}

/** מחווה רציפה DOWN → MOVE… → UP דרך מרכזי-הנקודות. */
export function buildPatternGesture(points: Record<number, [number, number]>, digits: number[]): string[] {
  const lines: string[] = [];
  digits.forEach((d, k) => {
    const [x, y] = points[d];
    lines.push(`input motionevent ${k === 0 ? "DOWN" : "MOVE"} ${x} ${y}`);
    lines.push("sleep 0.08");
  });
  const [lx, ly] = points[digits[digits.length - 1]];
  lines.push(`input motionevent UP ${lx} ${ly}`);
  return lines;
}

/** הזנת PIN/סיסמה. input text מצריך %s לרווח. */
export function buildTextEntry(text: string): string[] {
  const esc = text.replace(/ /g, "%s");
  return [`input text '${esc}'`, "sleep 0.3", "input keyevent KEYCODE_ENTER"];
}

export const WAKE_SCREEN_SCRIPT = "input keyevent KEYCODE_WAKEUP\nsleep 0.5\n";
export const BOUNCER_SWIPE_STARTS = [0.97, 0.99, 0.94] as const;

export function raiseBouncerScript({ width, height }: ScreenSize, start: number = BOUNCER_SWIPE_STARTS[0]): string {
  const x = Math.floor(width / 2);
  const from = Math.floor(height * start);
  const to = Math.floor(height * 0.3);
  return `input swipe ${x} ${from} ${x} ${to} 300\nsleep 0.9\n`;
}
