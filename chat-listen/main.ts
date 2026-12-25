/** chat-listen: wakes a T3 Code thread when a WhatsApp chat gets a message. See README.md. Started by the `chat-listen` script. */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import * as commands from "./commands";
import { seconds } from "./core";
import { T3Server, askChats, fileStore, httpBell, loadConfig, random } from "./io";
import type { Ports } from "./ports";

const USAGE = `chat-listen add "<שם, מספר או מזהה שיחה>" [--until 24h] [--do "מה לעשות כשמגיעה הודעה"]
                [--from "<שולח>"]... [--contains "<מילים>"]... [--include-me] [--gap 10m] [--thread ID]
chat-listen read <id> [-n 50] [--last N]     עם --last: גם הודעות קודמות, לפחות N בסך הכול
chat-listen send <id> ["<טקסט>"]     בלי טקסט: קורא מ־stdin
chat-listen send <id> --file <נתיב> [--name "<שם>"] ["<כיתוב>"]     תמונה או מסמך. --name: שם המסמך אצל הצד השני
chat-listen open <id> <הודעה>     מוריד את הקובץ של ההודעה ומדפיס איפה הוא
chat-listen choose <id> <הודעה> <מספר>     בחירה בכפתור או בשורה מרשימה, לפי מה ש־read הציג
chat-listen list
chat-listen remove <id>`;

const { UserError } = commands;
const { values, positionals } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        until: { type: "string", default: "24h" }, do: { type: "string" }, thread: { type: "string" }, gap: { type: "string" },
        from: { type: "string", multiple: true }, contains: { type: "string", multiple: true },
        "include-me": { type: "boolean" }, limit: { type: "string", short: "n", default: "50" }, last: { type: "string", default: "0" },
        file: { type: "string" }, name: { type: "string" }, help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }
})();

const now = () => Math.floor(Date.now() / 1000);
const time = (ts: number) => new Date(ts * 1000).toLocaleString("he-IL", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" }).replace(",", "");
const quote = (part: string) => `'${part.replaceAll("'", `'\\''`)}'`;

function duration(name: string, text: string): number {
  const value = seconds(text);
  if (value === null) throw new UserError(`${name}: "${text}" אינו משך זמן. דוגמאות: 90m, 24h, 3d.`);
  return value;
}

function moment(text: string): number {
  const date = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text) ? Date.parse(text.replace(" ", "T")) : NaN;
  return Number.isNaN(date) ? now() + duration("--until", text) : Math.floor(date / 1000);
}

async function main(): Promise<number> {
  const [command, target, ...rest] = positionals;
  if (values.help || !command) { console.log(USAGE); return values.help ? 0 : 2; }
  const id = () => { if (!target) throw new UserError(`חסר מזהה האזנה.\n\n${USAGE}`); return target; };

  const config = loadConfig(join(homedir(), ".config/chat-listen/config.json"));
  if (config.timeZone) process.env.TZ = config.timeZone;
  await using t3 = new T3Server(config.t3?.home);
  const ports: Ports = {
    chats: askChats(config.wacli), bell: httpBell(config.doorbell), t3,
    store: fileStore(join(homedir(), ".local/state/chat-listen")), now, time, random,
    checkCommand: (listener) => `${quote(join(import.meta.dir, "chat-listen"))} check ${listener}`,
  };
  switch (command) {
    case "add":
      if (!target) throw new UserError(`חסרה שיחה.\n\n${USAGE}`);
      console.log(await commands.add(ports, {
        query: target, threadId: values.thread ?? process.env.T3CODE_THREAD_ID, until: moment(values.until), from: values.from,
        contains: values.contains, includeMe: values["include-me"], gap: values.gap ? duration("--gap", values.gap) : undefined, task: values.do,
      }));
      return 0;
    case "read": {
      const limit = Number(values.limit), last = Number(values.last);
      if (!Number.isInteger(limit) || limit < 1) throw new UserError("-n צריך להיות מספר חיובי.");
      if (!Number.isInteger(last) || last < 0) throw new UserError("--last צריך להיות מספר חיובי.");
      await commands.read(ports, id(), { limit, last }, console.log);
      return 0;
    }
    case "choose":
      if (rest.length !== 2) throw new UserError(`חסרים מזהה הודעה ומספר.\n\n${USAGE}`);
      console.log(await commands.choose(ports, id(), rest[0]!, Number(rest[1])));
      return 0;
    case "send": {
      const file = values.file ? { path: resolve(process.env.CALLER_DIR ?? "", values.file), name: values.name } : undefined;
      console.log(await commands.send(ports, id(), rest.length || file ? rest.join(" ") : await Bun.stdin.text(), file));
      return 0;
    }
    case "open":
      if (rest.length !== 1) throw new UserError(`חסר מזהה הודעה.\n\n${USAGE}`);
      console.log(await commands.open(ports, id(), rest[0]!));
      return 0;
    case "check": return await commands.check(ports, id()) ? 0 : 1;
    case "list": console.log(await commands.list(ports, process.env.T3CODE_THREAD_ID)); return 0;
    case "remove": await commands.finish(ports, id()); console.log(`ההאזנה ${target} בוטלה.`); return 0;
    default: throw new UserError(`פקודה לא מוכרת: ${command}\n\n${USAGE}`);
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof UserError ? error.message : `chat-listen: ${(error as Error).message}`);
  process.exitCode = 2;
}
