#!/usr/bin/env bun
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { addRoute, removeRoute } from "./admin.ts";
import { bootstrap, checkSocket, duration, hostname, makePreview, port } from "./routes.ts";

const help = `Usage:
  preview config --listen-port PORT [--admin-socket PATH]
  preview add --host HOST --port PORT --ttl 45m --link-file PATH [--admin-socket PATH]
  preview remove --id ID [--admin-socket PATH]

Set PREVIEW_CADDY_ADMIN to use a different local admin socket.`;

function parse(args: string[], names: string[]) {
  const options = Object.fromEntries(
    ["admin-socket", ...names].map((key) => [key, { type: "string" as const }]),
  );
  return parseArgs({ args, options, strict: true, allowPositionals: false }).values;
}

function socketPath(path: string | undefined) {
  const runtime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`;
  return checkSocket(path ?? process.env.PREVIEW_CADDY_ADMIN ?? join(runtime, "preview-caddy.sock"));
}

function required(value: string | undefined, name: string) {
  if (!value) throw Error(`Provide --${name}.`);
  return value;
}

async function writeLink(path: string, link: string) {
  const file = await open(path, "wx", 0o600);
  try {
    try {
      await file.writeFile(`${link}\n`);
    } finally {
      await file.close();
    }
  } catch (error) {
    await unlink(path).catch(() => undefined);
    throw error;
  }
}

async function main([command, ...args]: string[]) {
  switch (command) {
    case "config": {
      const options = parse(args, ["listen-port"]);
      console.log(JSON.stringify(bootstrap(socketPath(options["admin-socket"]), port(options["listen-port"])), null, 2));
      return;
    }
    case "add": {
      const options = parse(args, ["host", "port", "ttl", "link-file"]);
      const socket = socketPath(options["admin-socket"]);
      const linkPath = required(options["link-file"], "link-file");
      const { id, expiresAt, link, route } = makePreview(hostname(options.host), port(options.port), duration(options.ttl));
      try {
        await addRoute(socket, route);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Preview registration failed.";
        throw Error(`${reason} Registration ID: ${id}.`);
      }
      try {
        await writeLink(linkPath, link);
      } catch {
        try {
          await removeRoute(socket, id);
        } catch {
          throw Error(`Could not write the private link or remove route ${id}. Retry removal with that ID.`);
        }
        throw Error("Could not write the private link file. The preview route was removed.");
      }
      console.log(JSON.stringify({ id, expiresAt }));
      return;
    }
    case "remove": {
      const options = parse(args, ["id"]);
      const id = required(options.id, "id");
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
        throw Error("Provide the registration ID returned by preview add.");
      }
      await removeRoute(socketPath(options["admin-socket"]), id);
      return;
    }
    case undefined:
    case "--help":
    case "-h":
      console.log(help);
      return;
    default:
      throw Error("Unknown command. Run preview --help.");
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Preview command failed.");
  process.exitCode = 1;
}
