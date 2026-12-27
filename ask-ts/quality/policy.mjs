// One runtime graph, two entry points. Tests may consume the product, never the reverse.
// The native parity suites import this reference test module and execute its CLI.
const reference = ["ask/test_ask.py", "ask/ask"];
export const scope = ["ask-ts", ".github/workflows/ask-ts-release.yml", ...reference];
export const roots = ["client/ask-client.ts", "server/main.ts"];
export const fixtures = ["engine/fixture-cli.ts", "server/fixtures/contract-entry.ts"];
export const isTest = file => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
const isTool = file => file.startsWith("quality/") || file === "eslint.config.mjs";
export const isSource = file => /\.[cm]?[jt]sx?$/.test(file);
export const production = file => !isTool(file) && !isTest(file) && !fixtures.includes(file);
export const guarded = file => reference.some(path => file === "../" + path)
  || file.startsWith("../.github/workflows/") || isTool(file) || isTest(file) || fixtures.includes(file)
  || /(^|\/)(test_.*\.py|Makefile|Dockerfile|package(-lock)?\.json|tsconfig.*\.json|build\.sh|\.gitignore)$/.test(file);

export function difference(expected, actual) {
  const found = new Set(actual);
  return expected.filter(file => !found.has(file)).sort();
}

// A moved line is the same debt. A different symbol, file, mode or issue kind is not.
export function classify(mode, issues, baseline) {
  const current = issues.flatMap(({file, ...groups}) =>
    Object.entries(groups).flatMap(([kind, items]) =>
      items.map(item => JSON.stringify([file, kind, Array.isArray(item) ? item.map(i => i.name).sort() : item.name]))));
  const known = baseline[mode].map(row => JSON.stringify(row));
  return { added: difference(current, known).map(key => JSON.parse(key)),
    removed: difference(known, current).map(key => JSON.parse(key)) };
}

export function forbiddenEdges(edges) {
  return edges.filter(({from, to}) => production(from) && !production(to));
}
