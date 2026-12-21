import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readCodexSession } from "./codex-store";

test("staged voice prefixes stay stable as delegation and closure arrive", () => {
  const dir = mkdtempSync(process.cwd() + "/.voice-test-");
  try {
    const path = dir + "/rollout.jsonl";
    const voice = (id: string, type: string, extra = {}) => ({
      type: "realtime_item", payload: { type, realtime_session_id: id, ...extra },
    });
    const text = (content: string) => ({
      type: "response_item", payload: { type: "message", role: "user", content },
    });
    const rows = [
      text("before"),
      voice("first", "realtime_session_started"),
      voice("first", "transcript_segment", { text: "repeated phrase", role: "user" }),
      voice("first", "realtime_session_closed"),
      voice("second", "realtime_session_started"),
      voice("second", "transcript_segment", { text: "repeated phrase", role: "user" }),
      text("<realtime_delegation>repeated phrase</realtime_delegation>"),
      voice("second", "realtime_session_closed"),
    ];
    const read = (count: number) => {
      writeFileSync(path, rows.slice(0, count).map((row, ordinal) =>
        JSON.stringify({ ...row, ordinal })).join("\n") + "\n");
      return readCodexSession(path, true)!;
    };
    const final = read(rows.length);
    expect(final.waiting).toBe(false);
    expect(final.messages[2].content).toBe("repeated phrase");
    expect(final.messages[5].role).toBe("control");
    for (let count = 1; count <= rows.length; count++) {
      const current = read(count);
      expect(current.messages).toEqual(final.messages.slice(0, current.messages.length));
      if (count === 3 || count === 6 || count === 7) expect(current.waiting).toBe(true);
    }
    expect(read(3).messages).toHaveLength(2);
    expect(read(6).messages).toHaveLength(5);
    expect(read(7).messages).toHaveLength(7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
