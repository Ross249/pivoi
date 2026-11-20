import parser from "@typescript-eslint/parser";
import gaze from "./tooling/eslint-plugin-gaze/index.mjs";

export default [
  { ignores: ["artifacts/**", "dist/**", ".cache/**", "verification/specs/**"] },
  {
    files: ["packages/**/*.ts", "verification/**/*.{ts,mjs}", "tooling/**/*.{ts,mjs}"],
    languageOptions: { parser, ecmaVersion: "latest", sourceType: "module" },
  },
  {
    files: ["packages/**/*.ts", "verification/**/*.{ts,mjs}", "tooling/**/*.{ts,mjs}"],
    plugins: { gaze },
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "error" },
    rules: { "gaze/no-silent-catch": "error" },
  },
  {
    files: ["packages/*/src/**/*.ts"],
    rules: { "gaze/strict-tsconfig-invariants": "error", "gaze/no-comment-slop": "error", "gaze/branded-domain-primitives": "error" },
  },
  {
    files: ["packages/{02-driver-cdp,05-orchestrator}/src/**/*.ts"],
    ignores: ["packages/02-driver-cdp/src/clock-primitive.ts"],
    rules: { "gaze/no-imperative-timers-in-capture": "error" },
  },
  {
    files: ["packages/01-core-math/src/**/*.ts"],
    rules: { "gaze/no-nondeterministic-globals-in-math": "error" },
  },
  {
    files: ["packages/*/src/**/*.ts"],
    ignores: ["packages/04-arbiter-jev/**"],
    rules: { "gaze/no-raw-network-outside-arbiter": "error" },
  },
];
