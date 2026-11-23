import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { ESLint } from "eslint";
import parser from "@typescript-eslint/parser";
import ts from "typescript";
import gaze from "./eslint-plugin-gaze/index.mjs";

const strict = ["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes", "noImplicitReturns", "noFallthroughCasesInSwitch"];

for (const entry of await readdir("packages", { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const filename = ts.findConfigFile(`packages/${entry.name}`, ts.sys.fileExists);
  assert.ok(filename, `Missing TypeScript config for ${entry.name}`);
  const config = ts.getParsedCommandLineOfConfigFile(filename, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: diagnostic => { throw Error(String(diagnostic.messageText)); },
  });
  for (const option of strict) assert.equal(config?.options[option], true, `Enable ${option} in ${filename}`);
}

async function collectTests(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter(entry => entry.isFile() && entry.name.endsWith(".test.ts") && !entry.parentPath.includes("node_modules") && !entry.parentPath.includes(".lake"))
    .map(entry => join(entry.parentPath, entry.name));
}

async function verifyLint() {
  const eslint = new ESLint();
  const results = await eslint.lintFiles(["packages", "verification", "tooling"]);
  const formatter = await eslint.loadFormatter("stylish");
  process.stdout.write(formatter.format(results));
  const tests = [...await collectTests("packages"), ...await collectTests("verification")];
  const testSource = (await Promise.all(tests.map(path => readFile(path, "utf8")))).join("\n");
  for (const result of results) {
    const source = result.source ?? await readFile(result.filePath, "utf8");
    for (const match of source.matchAll(/^[ \t]*\/\/\s*@invariant:\s*([A-Z][A-Z0-9]+-\d+)\b/gmu) ?? []) {
      assert.ok(testSource.includes(match[1]), `Find a test for ${match[1]} in ${result.filePath}`);
    }
  }
  const examples = [
    ["02-driver-cdp", "setTimeout(() => work(), 100);", "no-imperative-timers-in-capture"],
    ["05-orchestrator", "const { setTimeout: delay } = globalThis; delay(() => {}, 10);", "no-imperative-timers-in-capture"],
    ["01-core-math", "Date.now();", "no-nondeterministic-globals-in-math"],
    ["03-engine-saliency", "globalThis['fetch']('https://invalid');", "no-raw-network-outside-arbiter"],
    ["06-reporter", "const { fetch: load } = globalThis; void load('https://invalid');", "no-raw-network-outside-arbiter"],
    ["04-arbiter-jev", "try { work(); } catch { console.warn('ignored'); return []; }", "no-silent-catch"],
    ["04-arbiter-jev", "Promise.resolve().catch(() => null);", "no-silent-catch"],
    ["06-reporter", "export function render(x: number): string { return String(x); }", "branded-domain-primitives"],
    ["07-cli", "// TODO workaround\nexport const sample = true;", "no-comment-slop"],
  ];
  for (const [layer, code, expected] of examples) {
    const [example] = await eslint.lintText(code, { filePath: `packages/${layer}/src/negative-example.ts` });
    assert.ok(example?.messages.some(({ ruleId }) => ruleId === `gaze/${expected}`), `Missing negative gate ${expected}`);
  }
  const weakDir = await mkdtemp(join(tmpdir(), "pivoi-weak-tsconfig-"));
  try {
    await writeFile(join(weakDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: false } }));
    const isolated = new ESLint({
      cwd: weakDir,
      overrideConfigFile: true,
      overrideConfig: [{
        files: ["**/*.ts"],
        languageOptions: { parser, ecmaVersion: "latest", sourceType: "module" },
        plugins: { gaze },
        rules: { "gaze/strict-tsconfig-invariants": "error" },
      }],
    });
    const [weak] = await isolated.lintText("export const ok = true;\n", { filePath: join(weakDir, "sample.ts") });
    assert.ok(weak?.messages.some(({ ruleId }) => ruleId === "gaze/strict-tsconfig-invariants"),
      "Missing negative gate strict-tsconfig-invariants");
  } finally {
    await rm(weakDir, { recursive: true, force: true });
  }
  if (results.some(result => result.errorCount > 0 || result.warningCount > 0)) throw Error("ESLint gate failed");
  console.log(`${examples.length + 1} negative lint examples rejected with repair guidance`);
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(Error(`${command} exited with ${code ?? signal}`));
    });
  });
}

const results = await Promise.allSettled([
  run(process.execPath, ["--bun", "run", "tsc", "--noEmit"]),
  run(process.execPath, ["--bun", "run", "depcruise", "packages", "--config", "tooling/dependency-cruiser.cjs"]),
  run(process.execPath, ["test", "./packages/00-contracts/roundtrip.test.ts"]),
  run(process.execPath, ["tooling/verify-boundaries.mjs"]),
  verifyLint(),
]);

for (const result of results) {
  if (result.status === "rejected") {
    console.error(result.reason);
    process.exitCode = 1;
  }
}
