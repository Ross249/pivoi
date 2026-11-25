import { execFile, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import {
  findTsconfigFile,
  readEffectiveCompilerOptions,
  strictTsconfigOptions,
} from "./oxlint-plugin-gaze/tsconfig.ts";

const execFileAsync = promisify(execFile);
const oxlintBin = resolve("node_modules/oxlint/bin/oxlint");

for (const entry of await readdir("packages", { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const filename = findTsconfigFile(`packages/${entry.name}`);
  assert.ok(filename, `Missing TypeScript config for ${entry.name}`);
  const options = readEffectiveCompilerOptions(filename);
  for (const option of strictTsconfigOptions) {
    assert.equal(options[option], true, `Enable ${option} in ${filename}`);
  }
}

async function collectFiles(root, predicate) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter(entry =>
      entry.isFile()
      && !entry.parentPath.includes("node_modules")
      && !entry.parentPath.includes(".lake")
      && predicate(entry.name, entry.parentPath))
    .map(entry => join(entry.parentPath, entry.name));
}

async function runOxlintJson(args, cwd = process.cwd()) {
  let stdout = "";
  let exitCode = 0;
  try {
    ({ stdout } = await execFileAsync(process.execPath, [oxlintBin, "--format", "json", ...args], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    }));
  } catch (error) {
    if (typeof error?.stdout !== "string" || !error.stdout.trim()) throw error;
    stdout = error.stdout;
    exitCode = typeof error.code === "number" ? error.code : 1;
  }
  const parsed = JSON.parse(stdout);
  return { exitCode, diagnostics: parsed.diagnostics ?? [] };
}

async function verifyLint() {
  await run(process.execPath, [oxlintBin, "--config", resolve(".oxlintrc.json"), "packages", "verification", "tooling"]);

  const sources = [
    ...await collectFiles("packages", name => name.endsWith(".ts")),
    ...await collectFiles("verification", name => name.endsWith(".ts") || name.endsWith(".mjs")),
    ...await collectFiles("tooling", name => name.endsWith(".ts") || name.endsWith(".mjs")),
  ];
  const tests = [
    ...await collectFiles("packages", name => name.endsWith(".test.ts")),
    ...await collectFiles("verification", name => name.endsWith(".test.ts") || name.endsWith(".spec.ts")),
  ];
  const testSource = (await Promise.all(tests.map(path => readFile(path, "utf8")))).join("\n");
  const inlineDisablePattern = /(?:\/\/|\/\*)[ \t]*(?:oxlint|eslint)-(?:disable|enable)(?:-(?:next-)?line)?\b/u;

  for (const filePath of sources) {
    const source = await readFile(filePath, "utf8");
    for (const match of source.matchAll(/^[ \t]*\/\/\s*@invariant:\s*([A-Z][A-Z0-9]+-\d+)\b/gmu) ?? []) {
      assert.ok(testSource.includes(match[1]), `Find a test for ${match[1]} in ${filePath}`);
    }
    if (!filePath.endsWith("tooling/static.mjs") && !filePath.endsWith("tooling/static.ts")) {
      assert.equal(inlineDisablePattern.test(source), false, `Disallowed inline linter disable comment in ${filePath}`);
    }
  }

  const examples = [
    ["02-driver-cdp", "setTimeout(() => work(), 100);", "gaze(no-imperative-timers-in-capture)"],
    ["05-orchestrator", "const { setTimeout: delay } = globalThis; delay(() => {}, 10);", "gaze(no-imperative-timers-in-capture)"],
    ["01-core-math", "Date.now();", "gaze(no-nondeterministic-globals-in-math)"],
    ["03-engine-saliency", "globalThis['fetch']('https://invalid');", "gaze(no-raw-network-outside-arbiter)"],
    ["06-reporter", "const { fetch: load } = globalThis; void load('https://invalid');", "gaze(no-raw-network-outside-arbiter)"],
    ["04-arbiter-jev", "try { work(); } catch { console.warn('ignored'); return []; }", "gaze(no-silent-catch)"],
    ["04-arbiter-jev", "Promise.resolve().catch(() => null);", "gaze(no-silent-catch)"],
    ["06-reporter", "export function render(x: number): string { return String(x); }", "gaze(branded-domain-primitives)"],
    ["07-cli", "// TODO workaround\nexport const sample = true;", "gaze(no-comment-slop)"],
    ["07-cli", "export const runtime = Bun.version;", "eslint(no-restricted-globals)"],
  ];

  const negativeDir = await mkdtemp(join(tmpdir(), "pivoi-negative-lint-"));
  try {
    await copyFile(resolve("tsconfig.json"), join(negativeDir, "tsconfig.json"));
    const pluginPath = resolve("tooling/oxlint-plugin-gaze/index.ts");
    const rootConfig = JSON.parse(await readFile(resolve(".oxlintrc.json"), "utf8"));
    delete rootConfig.$schema;
    rootConfig.jsPlugins = [{ name: "gaze", specifier: pluginPath }];
    const negativeConfigPath = join(negativeDir, ".oxlintrc.json");
    await writeFile(negativeConfigPath, `${JSON.stringify(rootConfig, null, 2)}\n`);
    const written = [];
    for (const [index, [layer, code, expected]] of examples.entries()) {
      const dir = join(negativeDir, "packages", layer, "src");
      await mkdir(dir, { recursive: true });
      const file = join(dir, `negative-${index}.ts`);
      await writeFile(file, `${code}\n`);
      written.push({ file, expected });
    }
    const { diagnostics } = await runOxlintJson(
      ["--config", negativeConfigPath, join(negativeDir, "packages")],
      negativeDir,
    );
    for (const { file, expected } of written) {
      const hit = diagnostics.some(diag => resolve(negativeDir, diag.filename) === resolve(file) && diag.code === expected);
      assert.ok(hit, `Missing negative gate ${expected} for ${file}; got ${JSON.stringify(diagnostics.filter(d => resolve(negativeDir, d.filename) === resolve(file)))}`);
    }
  } finally {
    await rm(negativeDir, { recursive: true, force: true });
  }

  const weakDir = await mkdtemp(join(tmpdir(), "pivoi-weak-tsconfig-"));
  try {
    await writeFile(join(weakDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: false } }));
    const weakConfigPath = join(weakDir, ".oxlintrc.json");
    await writeFile(weakConfigPath, JSON.stringify({
      jsPlugins: [{ name: "gaze", specifier: resolve("tooling/oxlint-plugin-gaze/index.ts") }],
      rules: { "gaze/strict-tsconfig-invariants": "error" },
    }, null, 2) + "\n");
    const sample = join(weakDir, "sample.ts");
    await writeFile(sample, "export const ok = true;\n");
    const { diagnostics } = await runOxlintJson(["--config", weakConfigPath, sample], weakDir);
    assert.ok(
      diagnostics.some(diag => diag.code === "gaze(strict-tsconfig-invariants)"),
      `Missing negative gate strict-tsconfig-invariants; got ${JSON.stringify(diagnostics)}`,
    );
  } finally {
    await rm(weakDir, { recursive: true, force: true });
  }
  console.log(`${examples.length + 1} negative lint examples rejected with repair guidance`);
}

function run(command, args) {
  return new Promise((resolveDone, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveDone();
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
