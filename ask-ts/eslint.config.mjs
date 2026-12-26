import parser from "@typescript-eslint/parser";
import ts from "@typescript-eslint/eslint-plugin";

const unused = ["error", { args: "all", argsIgnorePattern: "^_", caughtErrors: "none" }];
export default [
  { ignores: [".quality-output/**"] },
  {
    files: ["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "error" },
    rules: {
      "no-unused-vars": unused,
      "no-unreachable": "error",
      "no-dupe-else-if": "error",
      "no-constant-condition": ["error", { checkLoops: false }],
      "no-constant-binary-expression": "error",
      "no-useless-return": "error",
    },
  },
  {
    files: ["**/*.{ts,mts,cts,tsx}"],
    languageOptions: { parser },
    plugins: { ts },
    rules: {
      "no-unused-vars": "off", "ts/no-unused-vars": unused,
      "ts/ban-ts-comment": ["error", {"ts-expect-error": "allow-with-description"}],
    },
  },
];
