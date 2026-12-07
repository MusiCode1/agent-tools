// core/recon — סקריפט-ה-recon ופרסור הפלט. טהור.

import type { ScreenSize } from "./bouncer";

export interface Recon {
  keyguard: boolean | null;
  call: boolean;
  size: string;
  top: string;
}

export function reconScript(): string {
  return [
    "echo KG=$(dumpsys window 2>/dev/null | grep -m1 -o 'isKeyguardShowing=[a-z]*')",
    "echo CALL=$(dumpsys telephony.registry 2>/dev/null | grep -m1 -o 'mCallState=[0-9]*')",
    "size=$(dumpsys window displays 2>/dev/null | awk '/Display: mDisplayId=0 / {default_display=1; next} /Display: mDisplayId=/ {default_display=0} default_display && / cur=/ {sub(/^.* cur=/, \"\"); sub(/ .*/, \"\"); print; exit}')",
    "if [ -z \"$size\" ]; then size=$(wm size 2>/dev/null | grep -o '[0-9][0-9]*x[0-9][0-9]*' | tail -1); fi",
    'echo "SIZE=$size"',
    "echo TOP=$(dumpsys activity activities 2>/dev/null | grep -m1 -o 'topResumedActivity=[^ ]*')",
  ].join("\n") + "\n";
}

export function parseRecon(out: string): Recon {
  const kg = /^KG=isKeyguardShowing=(true|false)$/m.exec(out)?.[1];
  const call = /mCallState=([0-9]*)/.exec(out)?.[1] ?? "0";
  const size = /SIZE=([0-9x]*)/.exec(out)?.[1] ?? "";
  const top = /TOP=(\S*)/.exec(out)?.[1] ?? "";
  return { keyguard: kg === undefined ? null : kg === "true", call: !(call === "" || call === "0"), size, top };
}

export function parseScreenSize(size: string): ScreenSize | null {
  const match = /^(\d+)x(\d+)$/.exec(size);
  if (!match) return null;
  const width = Number(match[1]), height = Number(match[2]);
  return Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0
    ? { width, height }
    : null;
}
