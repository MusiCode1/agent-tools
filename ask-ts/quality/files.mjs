import { readdirSync } from "node:fs";
import { isSource } from "./policy.mjs";

function walk(dir = "") {
  return readdirSync(dir || ".", { withFileTypes: true }).flatMap(entry => {
    const file = dir + entry.name;
    if (file === "node_modules" || file === ".quality-output") return [];
    if (entry.isSymbolicLink()) throw new Error("Unclassified symlink " + file);
    return entry.isDirectory() ? walk(file + "/") : [file];
  });
}
export const files = walk().filter(isSource).sort();
