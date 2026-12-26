import { files } from "./files.mjs";
import { roots, fixtures, isTest, production } from "./policy.mjs";
export default {
  entry: [...roots.map(f => f + "!"), ...fixtures, ...files.filter(isTest),
    "eslint.config.mjs", "quality/check.mjs", "quality/install.mjs", "quality/hook.mjs", "quality/knip.mjs"],
  project: files.map(f => production(f) ? f + "!" : f),
  includeEntryExports: true,
};
