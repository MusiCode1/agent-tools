import { appendJsonl } from "../../framework/log.ts";
import { xdgPath } from "../../framework/config.ts";
import type { HookInput, HookOutcome, HookRuntime } from "../../framework/types.ts";

// Keep parity with Python's Unicode-aware \b (avoid matching e.g. "pkillא")
// without using regex lookbehind.
const CMD_START =
  "(?:^|[;&|(\\n`{]|\\$\\()\\s*(?:(?:sudo|exec|nohup|command|env|timeout\\s+\\S+|nice(?:\\s+-n\\s*-?\\d+)?)\\s+)*";
const NOT_WORD_AFTER = "(?![A-Za-z0-9_\\u0590-\\u05ff\\u0600-\\u06ff\\u0400-\\u04ff\\u0370-\\u03ff])";
const NOT_WORD_BEFORE = "(?:^|[^A-Za-z0-9_\\u0590-\\u05ff\\u0600-\\u06ff\\u0400-\\u04ff\\u0370-\\u03ff])";

interface PatternSpec {
  kind: string;
  rx: RegExp;
}

const PATTERNS: PatternSpec[] = [
  {
    kind: "pkill/killall",
    rx: new RegExp(CMD_START + "(?:\\S*/)?(?:pkill|killall)" + NOT_WORD_AFTER, "m"),
  },
  {
    kind: "pgrep | xargs kill",
    rx: new RegExp(
      NOT_WORD_BEFORE +
        "pgrep" +
        NOT_WORD_AFTER +
        "[^\\n;]*\\|\\s*(?:sudo\\s+)?xargs" +
        NOT_WORD_AFTER +
        "[^\\n;|]*" +
        NOT_WORD_BEFORE +
        "kill" +
        NOT_WORD_AFTER,
    ),
  },
  {
    kind: "kill $(pgrep …)",
    rx: new RegExp(
      NOT_WORD_BEFORE +
        "kill" +
        NOT_WORD_AFTER +
        "[^\\n;|]*(?:\\$\\(|`)\\s*pgrep" +
        NOT_WORD_AFTER,
    ),
  },
  {
    kind: "pidof → kill",
    rx: new RegExp(
      NOT_WORD_BEFORE +
        "kill" +
        NOT_WORD_AFTER +
        "[^\\n;|]*(?:\\$\\(|`)\\s*pidof" +
        NOT_WORD_AFTER,
    ),
  },
];

// Unicode flag (`u`) ensures astral codepoints (e.g. emoji) count as 1 char, matching Python `re`.
const BYPASS_RX = /#\s*allow-pkill:\s*(\S.{9,})/iu;

function formatBlockMessage(kind: string): string {
  return (
    "🛑 הריגה לפי שם/תבנית נחסמה (" +
    kind +
    ") — כלל 90: הורגים רק PID שהשקת.\n" +
    "• מצא את ה-PID שלך: מה ששמרת בהשקה ($!, קובץ pid, tmux), או\n" +
    '  ps -o pid,ppid,etime,cmd -u "$USER" | grep <תבנית>   ← ובחר רק את שלך.\n' +
    "• אז: kill <PID>\n" +
    "• אם באמת אין דרך אחרת — הוסף לפקודה הערה עם נימוק:\n" +
    "    <הפקודה>  # allow-pkill: <למה אין דרך אחרת, 10+ תווים>\n" +
    "  העקיפה נרשמת ביומן."
  );
}

function logPath(): string {
  return xdgPath("CACHE", "~/.cache", ["kill-by-name-gate.jsonl"]);
}

function formatTimestamp(): string {
  return new Date().toISOString();
}

export function runKillByName(input: HookInput, _runtime: HookRuntime): HookOutcome {
  const cmd = input.command;
  if (cmd.length === 0) return { kind: "allow" };

  // Fast substring pre-check: 99.9% of commands exit here without touching regexes.
  if (
    cmd.indexOf("pkill") < 0 &&
    cmd.indexOf("killall") < 0 &&
    cmd.indexOf("pgrep") < 0 &&
    cmd.indexOf("pidof") < 0
  ) {
    return { kind: "allow" };
  }

  let matchedKind = "";
  for (let i = 0; i < PATTERNS.length; i++) {
    const spec = PATTERNS[i]!;
    if (spec.rx.test(cmd)) {
      matchedKind = spec.kind;
      break;
    }
  }
  if (matchedKind.length === 0) return { kind: "allow" };

  const bypassMatch = BYPASS_RX.exec(cmd);
  const reason = bypassMatch && bypassMatch[1] ? bypassMatch[1].trim() : "";

  const baseEntry: Record<string, unknown> = {
    ts: formatTimestamp(),
    session: input.sessionId.length > 0 ? input.sessionId : null,
    cwd: input.cwd,
    kind: matchedKind,
    command: cmd.slice(0, 500),
  };

  if (reason.length > 0) {
    baseEntry.decision = "bypass";
    baseEntry.reason = reason;
    appendJsonl(logPath(), baseEntry);
    return { kind: "allow" };
  }

  baseEntry.decision = "block";
  appendJsonl(logPath(), baseEntry);
  return {
    kind: "block",
    stderr: formatBlockMessage(matchedKind) + "\n",
  };
}
