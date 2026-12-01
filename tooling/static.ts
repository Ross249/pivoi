import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { runDependencyCruise } from "./dependency-cruiser.ts";
import {
  findTsconfigFile,
  readEffectiveCompilerOptions,
  strictTsconfigOptions,
} from "./oxlint-plugin-gaze/tsconfig.ts";
import { allRegisteredTestFiles, testSuites } from "./test-suites.ts";

interface OxlintDiagnostic {
  filename: string;
  code: string;
}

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

async function collectFiles(root: string, predicate: (name: string, parentPath: string) => boolean): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter(entry =>
      entry.isFile()
      && !entry.parentPath.includes("node_modules")
      && !entry.parentPath.includes(".lake")
      && predicate(entry.name, entry.parentPath))
    .map(entry => join(entry.parentPath, entry.name));
}

async function verifyTypeScriptOnly(): Promise<void> {
  const forbiddenExt = /\.(?:js|mjs|cjs)$/u;
  const offenders: string[] = [];
  for (const entry of await readdir(".", { withFileTypes: true })) {
    if (entry.isFile() && forbiddenExt.test(entry.name)) offenders.push(entry.name);
  }
  for (const dir of ["packages", "tooling", "verification"]) {
    offenders.push(...await collectFiles(dir, name => forbiddenExt.test(name)));
  }
  assert.deepEqual(offenders, [], `Found disallowed JS/MJS/CJS source files (use .ts instead): ${offenders.join(", ")}`);
}

async function runOxlintJson(args: string[], cwd = process.cwd()): Promise<{ exitCode: number; diagnostics: OxlintDiagnostic[] }> {
  let stdout = "";
  let exitCode = 0;
  try {
    ({ stdout } = await execFileAsync(process.execPath, [oxlintBin, "--format", "json", ...args], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    }));
  } catch (error) {
    const execError = error as { stdout?: unknown; code?: unknown };
    if (typeof execError.stdout !== "string" || !execError.stdout.trim()) throw error;
    stdout = execError.stdout;
    exitCode = typeof execError.code === "number" ? execError.code : 1;
  }
  const parsed = JSON.parse(stdout) as { diagnostics?: OxlintDiagnostic[] };
  return { exitCode, diagnostics: parsed.diagnostics ?? [] };
}

async function verifyLint(): Promise<void> {
  await run(process.execPath, [oxlintBin, "--config", resolve(".oxlintrc.json"), "packages", "verification", "tooling"]);

  const sources = [
    ...await collectFiles("packages", name => name.endsWith(".ts")),
    ...await collectFiles("verification", name => name.endsWith(".ts")),
    ...await collectFiles("tooling", name => name.endsWith(".ts")),
  ];
  const tests = [
    ...await collectFiles("packages", name => name.endsWith(".test.ts")),
    ...await collectFiles("verification", name => name.endsWith(".test.ts")),
  ];
  const testSource = (await Promise.all(tests.map(path => readFile(path, "utf8")))).join("\n");
  const inlineDisablePattern = /(?:\/\/|\/\*)[ \t]*(?:oxlint|eslint)-(?:disable|enable)(?:-(?:next-)?line)?\b/u;

  for (const filePath of sources) {
    const source = await readFile(filePath, "utf8");
    for (const match of source.matchAll(/^[ \t]*\/\/\s*@invariant:\s*([A-Z][A-Z0-9]+-\d+)\b/gmu)) {
      const id = match[1];
      assert.ok(id && testSource.includes(id), `Find a test for ${id} in ${filePath}`);
    }
    if (!filePath.endsWith("tooling/static.ts")) {
      assert.equal(inlineDisablePattern.test(source), false, `Disallowed inline linter disable comment in ${filePath}`);
    }
  }

  const examples: readonly (readonly [string, string, string])[] = [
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
    ["07-cli", "export function fail(): never { throw Error('boom'); }", "unicorn(throw-new-error)"],
    ["07-cli", "export function first(items: readonly string[]): string { return items[0]!; }", "typescript(no-non-null-assertion)"],
    ["07-cli", 'import { test } from "node:test"; void test;', "eslint(no-restricted-imports)"],
    ["00-contracts", 'export const oldReport = "pivoi-report/1";', "gaze(single-contract-format)"],
    ["00-contracts", 'export const retiredReport = "pivoi-report/2";', "gaze(single-contract-format)"],
    ["00-contracts", 'export const oldBundle = "pivoi-report-bundle/1";', "gaze(single-contract-format)"],
    ["07-cli", 'export const flag = "--offline-jev";', "gaze(single-contract-format)"],
    ["07-cli", 'export const flag = "--max-wait-for-load";', "gaze(single-contract-format)"],
    ["00-contracts", 'export const auditReportFileSchema = z.union([first, second]);', "gaze(single-contract-format)"],
    ["00-contracts", 'export const report = { schemaVersion: 1 };', "gaze(single-contract-format)"],
    ["00-contracts", 'export const schema = z.object({ "schemaVersion": z.literal(1) });', "gaze(single-contract-format)"],
    ["00-contracts", 'export interface Snapshot { schemaVersion: number; }', "gaze(single-contract-format)"],
    ["00-contracts", 'export const schema = z.object({ schemaVersion: z.union([old, current]) });', "gaze(single-contract-format)"],
    ["00-contracts", 'export const auditReportSchema = z.union([old, current]);', "gaze(single-contract-format)"],
    ["00-contracts", 'export const schema = z.discriminatedUnion("schemaVersion", [old, current]);', "gaze(single-contract-format)"],
    ["00-contracts", 'export interface Snapshot { schemaVersion: "pivoi-format/1" | "pivoi-format/2"; }', "gaze(single-contract-format)"],
  ];

  const negativeDir = await mkdtemp(join(tmpdir(), "pivoi-negative-lint-"));
  try {
    await copyFile(resolve("tsconfig.json"), join(negativeDir, "tsconfig.json"));
    const pluginPath = resolve("tooling/oxlint-plugin-gaze/index.ts");
    const rootConfig = JSON.parse(await readFile(resolve(".oxlintrc.json"), "utf8")) as Record<string, unknown>;
    delete rootConfig.$schema;
    rootConfig.jsPlugins = [{ name: "gaze", specifier: pluginPath }];
    const negativeConfigPath = join(negativeDir, ".oxlintrc.json");
    await writeFile(negativeConfigPath, `${JSON.stringify(rootConfig, null, 2)}\n`);
    const written: { file: string; expected: string }[] = [];
    for (const [index, [layer, code, expected]] of examples.entries()) {
      const dir = join(negativeDir, "packages", layer, "src");
      await mkdir(dir, { recursive: true });
      const file = join(dir, `negative-${index}.ts`);
      await writeFile(file, `${code}\n`);
      written.push({ file, expected });
    }
    const toolingDir = join(negativeDir, "tooling");
    await mkdir(toolingDir, { recursive: true });
    const retiredCapture = join(toolingDir, "negative-capture.ts");
    await writeFile(retiredCapture, 'export const captureVersion = "pivoi-capture/1";\n');
    written.push({ file: retiredCapture, expected: "gaze(single-contract-format)" });
    const currentContracts = join(toolingDir, "positive-contracts.ts");
    await writeFile(currentContracts, [
      'export const report = { schemaVersion: "pivoi-report/3", devices: {} };',
      'export const captureVersion = "pivoi-capture/2";',
      'export interface Snapshot { schemaVersion: "pivoi-verification/1"; }',
      'export const port = { fallback: "local", clipboard: "copy" };',
    ].join("\n") + "\n");
    const toolingSlop = join(toolingDir, "negative-slop.ts");
    await writeFile(toolingSlop, "// TODO workaround\nexport const sample = true;\n");
    written.push({ file: toolingSlop, expected: "gaze(no-comment-slop)" });
    const { diagnostics } = await runOxlintJson(
      ["--config", negativeConfigPath, join(negativeDir, "packages"), toolingDir],
      negativeDir,
    );
    assert.equal(diagnostics.some(diag => resolve(negativeDir, diag.filename) === resolve(currentContracts)), false,
      `Current contracts and operational fallback must pass lint: ${JSON.stringify(diagnostics)}`);
    for (const { file, expected } of written) {
      const hit = diagnostics.some(diag => resolve(negativeDir, diag.filename) === resolve(file) && diag.code === expected);
      assert.ok(
        hit,
        `Missing negative gate ${expected} for ${file}; got ${JSON.stringify(diagnostics.filter(d => resolve(negativeDir, d.filename) === resolve(file)))}`,
      );
    }
  } finally {
    await rm(negativeDir, { recursive: true, force: true });
  }

  const weakDir = await mkdtemp(join(tmpdir(), "pivoi-weak-tsconfig-"));
  try {
    const partialStrict = Object.fromEntries(
      strictTsconfigOptions
        .filter(option => option !== "erasableSyntaxOnly")
        .map(option => [option, true]),
    );
    await writeFile(join(weakDir, "tsconfig.json"), JSON.stringify({ compilerOptions: partialStrict }));
    const weakConfigPath = join(weakDir, ".oxlintrc.json");
    await writeFile(
      weakConfigPath,
      `${JSON.stringify({
        jsPlugins: [{ name: "gaze", specifier: resolve("tooling/oxlint-plugin-gaze/index.ts") }],
        rules: { "gaze/strict-tsconfig-invariants": "error" },
      }, null, 2)}\n`,
    );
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
  console.log(`${examples.length + 3} negative lint examples rejected with repair guidance`);
}

interface PackageManifest {
  name?: string;
  version?: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const dependencyFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

function validateWorkspaceManifests(entries: readonly { path: string; isWorkspace: boolean; manifest: PackageManifest }[]): void {
  const seen = new Map<string, { version: string; source: string }>();
  const workspacePackages = new Set<string>();
  const workspaceExternals = new Set<string>();
  for (const { path, isWorkspace, manifest } of entries) {
    if (isWorkspace) {
      assert.equal(manifest.private, true, `Workspace package ${path} must declare "private": true`);
      assert.equal(manifest.version, "0.0.0", `Workspace package ${path} must pin "version": "0.0.0"`);
      if (manifest.name) workspacePackages.add(manifest.name);
    }
    const localDeps = new Map<string, string>();
    for (const field of dependencyFields) {
      const deps = manifest[field];
      if (!deps) continue;
      for (const [name, version] of Object.entries(deps)) {
        const previousField = localDeps.get(name);
        assert.equal(previousField, undefined, `Duplicate dependency "${name}" in ${path} (${previousField} and ${field})`);
        localDeps.set(name, field);
        if (isWorkspace && !version.startsWith("workspace:")) workspaceExternals.add(name);
        const source = `${path}#${field}`;
        const existing = seen.get(name);
        if (!existing) {
          seen.set(name, { version, source });
        } else {
          assert.equal(
            version,
            existing.version,
            `Dependency version mismatch for "${name}": ${existing.version} (${existing.source}) vs ${version} (${source})`,
          );
        }
      }
    }
  }
  const root = entries.find(entry => !entry.isWorkspace);
  for (const name of Object.keys(root?.manifest.devDependencies ?? {})) {
    if (!workspacePackages.has(name)) {
      assert.equal(
        workspaceExternals.has(name),
        false,
        `Root devDependencies must not duplicate workspace dependency "${name}"`,
      );
    }
  }
}

async function verifyWorkspaceManifests(): Promise<void> {
  const rootManifest = JSON.parse(await readFile("package.json", "utf8")) as PackageManifest;
  const manifests: { path: string; isWorkspace: boolean; manifest: PackageManifest }[] = [
    { path: "package.json", isWorkspace: false, manifest: rootManifest },
  ];
  const entries = (await readdir("packages", { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
  for (const entry of entries) {
    const manifestPath = join("packages", entry.name, "package.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as PackageManifest;
    manifests.push({ path: manifestPath, isWorkspace: true, manifest });
  }
  validateWorkspaceManifests(manifests);

  assert.throws(
    () =>
      validateWorkspaceManifests([
        { path: "package.json", isWorkspace: false, manifest: { dependencies: { sharp: "0.34.5" } } },
        { path: "packages/sample/package.json", isWorkspace: true, manifest: { private: true, version: "0.0.0", dependencies: { sharp: "0.34.4" } } },
      ]),
    /Dependency version mismatch for "sharp"/u,
  );
  assert.throws(
    () =>
      validateWorkspaceManifests([
        { path: "packages/sample/package.json", isWorkspace: true, manifest: { private: true, version: "0.1.0" } },
      ]),
    /must pin "version": "0\.0\.0"/u,
  );
  assert.throws(
    () =>
      validateWorkspaceManifests([
        { path: "packages/sample/package.json", isWorkspace: true, manifest: { private: false, version: "0.0.0" } },
      ]),
    /must declare "private": true/u,
  );
  assert.throws(
    () =>
      validateWorkspaceManifests([
        { path: "package.json", isWorkspace: false, manifest: { dependencies: { sharp: "0.34.5" }, devDependencies: { sharp: "0.34.5" } } },
      ]),
    /Duplicate dependency "sharp"/u,
  );
  assert.throws(
    () =>
      validateWorkspaceManifests([
        { path: "package.json", isWorkspace: false, manifest: { devDependencies: { zod: "4.6.7" } } },
        { path: "packages/00-contracts/package.json", isWorkspace: true, manifest: { private: true, version: "0.0.0", dependencies: { zod: "4.6.7" } } },
      ]),
    /must not duplicate workspace dependency "zod"/u,
  );
}

async function verifyArchitecture(): Promise<void> {
  const result = await runDependencyCruise(["packages"], { outputType: "err" });
  if (typeof result.output === "string" && result.output.length > 0) {
    process.stdout.write(result.output);
  }
  if (result.exitCode !== 0) {
    throw new Error(`dependency-cruiser exited with ${result.exitCode}`);
  }
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolveDone, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveDone();
      else reject(new Error(`${command} exited with ${code ?? signal}`));
    });
  });
}

async function verifyTestConventions(): Promise<void> {
  const specFiles: string[] = [];
  const discoveredTests: string[] = [];
  for (const dir of ["packages", "tooling", "verification"]) {
    specFiles.push(...await collectFiles(dir, name => name.endsWith(".spec.ts")));
    discoveredTests.push(...await collectFiles(dir, name => name.endsWith(".test.ts")));
  }
  assert.deepEqual(specFiles, [], `Use *.test.ts instead of *.spec.ts: ${specFiles.join(", ")}`);
  const normalizedDiscovered = discoveredTests.map(file => file.replaceAll("\\", "/")).sort();
  const normalizedRegistered = [...allRegisteredTestFiles].sort();
  assert.equal(
    new Set(normalizedRegistered).size,
    normalizedRegistered.length,
    "Duplicate test file registered in tooling/test-suites.ts",
  );
  assert.deepEqual(
    normalizedDiscovered,
    normalizedRegistered,
    "Every *.test.ts file must be registered in tooling/test-suites.ts",
  );
}

const results = await Promise.allSettled([
  verifyTypeScriptOnly(),
  verifyWorkspaceManifests(),
  verifyTestConventions(),
  run(process.execPath, ["--bun", "run", "tsc", "--noEmit"]),
  run(process.execPath, ["--bun", "run", "knip"]),
  verifyArchitecture(),
  run(process.execPath, ["test", ...testSuites.contracts]),
  run(process.execPath, ["tooling/verify-boundaries.ts"]),
  verifyLint(),
]);

for (const result of results) {
  if (result.status === "rejected") {
    console.error(result.reason);
    process.exitCode = 1;
  }
}
