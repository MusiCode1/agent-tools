/**
 * מזהה הודעה במסד. מקור אחד לייצוא (db.ts) ולניקוי (sessions-scrub):
 * אם השניים יחשבו אחרת, ייצוא חוזר של סשן שנוקה ייצור כפילויות.
 *
 * `position` הוא המיקום בסשן: מספר להודעה רגילה, ו-`${seq}+${k}` להודעת
 * צד (aside) שבאה אחרי הודעה רגילה `seq`. הטקסט הוא הטקסט אחרי redact.
 */
import { createHash } from "node:crypto";

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function messageId(machine: string, agent: string, sessionId: string,
                          position: number | string, contentHash: string): string {
  return sha(`${machine}\0${agent}\0${sessionId}\0${position}\0${contentHash}`).slice(0, 32);
}
