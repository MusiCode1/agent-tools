import { Knowledge, diaryLag } from "./knowledge";
import { indexWarningSeconds } from "./knowledge-status";
import { Engine } from "./engine";
import { delayedSessionSources, searchSessions, showSession } from "./sessions-cli";
import { SOURCES, type Source } from "../server/config";

const raw = process.env.ASK_SOURCES;
const sources = raw === undefined ? null : raw.split(",").map((source) => source.trim())
  .filter((source): source is Source => SOURCES.includes(source as Source));
const knowledge = new Knowledge();
try {
  const engine = new Engine({ sessions: searchSessions, session: showSession, delayedSessions: delayedSessionSources,
    knowledge: (args, ctx, signal) => knowledge.search(args, ctx, signal),
    diary: (args, ctx, signal) => knowledge.diary(args, ctx, signal), diaryLag, indexWarningSeconds });
  const reply = await engine.cli(process.argv.slice(2), sources);
  process.stdout.write(reply.stdout);
  process.stderr.write(reply.stderr);
  process.exitCode = reply.code;
} finally {
  knowledge.close();
}
