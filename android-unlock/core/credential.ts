// core/credential — בחירת סוג-הקרדנציאל מהשדות. טהור.

export type CredType = "pattern" | "pin" | "password";

export const CRED_FIELDS: Record<CredType, string> = {
  pattern: "screen-lock-pattern",
  pin: "screen-lock-pin",
  password: "screen-lock-password",
};

export const CRED_TYPES: readonly CredType[] = ["pattern", "pin", "password"];

export function resolveCredentialType(
  fields: Record<string, string | undefined>,
  requested?: CredType,
): { type: CredType; value: string } {
  const types = requested ? [requested] : CRED_TYPES;
  for (const type of types) {
    const value = fields[CRED_FIELDS[type]];
    if (value) return { type, value };
  }
  for (const type of types) {
    const value = fields[type];
    if (value) return { type, value };
  }
  if (requested) throw new Error(`לפריט אין שדה '${CRED_FIELDS[requested]}' או '${requested}'`);
  throw new Error("לא נמצא שדה נעילה (screen-lock-pattern/-pin/-password או pattern/pin/password) בפריט");
}
