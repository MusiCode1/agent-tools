import { redact, type RedactStats } from "./redact";

export function repairStagedJson(raw: string, filtered: string): unknown {
  function stop(): never {
    throw new Error("could not safely sanitize staged JSON payload");
  }
  try {
    const pieces: string[] = [];
    let position = 0;
    let repairs = 0;

    function take(fragment: string): string {
      if (!filtered.startsWith(fragment, position)) stop();
      const start = position;
      position += fragment.length;
      return filtered.slice(start, position);
    }

    function literal(fragment: string) {
      pieces.push(take(fragment));
    }

    function emit(value: unknown, key?: string) {
      const prefix = key === undefined ? "" : JSON.stringify(key) + ":";
      if (typeof value === "string") {
        const stats: RedactStats = {};
        const fragment = take(redact(prefix + JSON.stringify(value), stats));
        if (!fragment.startsWith(prefix) || !fragment.endsWith('"')) stop();
        const field = fragment.slice(prefix.length);
        if (stats["json-key"]) {
          const masked = ' "[REDACTED]"';
          if (stats["json-key"] !== 1 || !field.startsWith(masked)) stop();
          if (field !== masked) repairs++;
          pieces.push(fragment.slice(0, prefix.length + masked.length));
          return;
        }
        // The last quote terminates the value and is excluded from repair.
        const escaped = field.slice(0, -1).replace(
          /(\[REDACTED:(cli-password|env)(?::[a-f0-9]{8})?\])"/g,
          (_, marker: string, rule: string) => {
            if (!stats[rule]) stop();
            repairs++;
            return marker + '\\"';
          },
        ) + '"';
        if (typeof JSON.parse(escaped) !== "string") stop();
        pieces.push(fragment.slice(0, prefix.length) + escaped);
        return;
      }

      if (prefix) literal(prefix);
      if (value === null || typeof value !== "object") {
        literal(JSON.stringify(value));
        return;
      }
      const array = Array.isArray(value);
      literal(array ? "[" : "{");
      Object.entries(value).forEach(([name, item], index) => {
        if (index) literal(",");
        emit(item, array ? undefined : name);
      });
      literal(array ? "]" : "}");
    }

    emit(JSON.parse(raw));
    if (position !== filtered.length || repairs === 0) stop();
    const result = pieces.join("");
    if (redact(result) !== result) stop();
    return JSON.parse(result);
  } catch {
    return stop();
  }
}
