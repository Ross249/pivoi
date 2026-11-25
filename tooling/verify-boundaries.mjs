import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const temporary = await mkdtemp(join(tmpdir(), "pivoi-boundaries-"));
try {
  await mkdir(join(temporary, "packages/01-core-math/src"), { recursive: true });
  await mkdir(join(temporary, "packages/04-arbiter-jev/src"), { recursive: true });
  await writeFile(join(temporary, "tsconfig.json"), '{"compilerOptions":{"moduleResolution":"bundler","module":"esnext"}}');
  await writeFile(join(temporary, "packages/04-arbiter-jev/src/example.ts"), "export interface Remote { url: string }");
  await writeFile(join(temporary, "outside.ts"), "export const outside = true;");
  await writeFile(join(temporary, "packages/01-core-math/src/example.ts"), [
    'import type { Remote } from "../../04-arbiter-jev/src/example.ts";',
    'import { readFile } from "node:fs/promises";',
    'export { outside } from "../../../outside.ts";',
    'export const read = (remote: Remote) => readFile(remote.url);',
  ].join("\n"));
  const cruise = resolve("node_modules/dependency-cruiser/bin/dependency-cruiser.mjs");
  let output;
  try {
    output = (await promisify(execFile)(process.execPath, [cruise, "packages", "--config",
      resolve("tooling/dependency-cruiser.cjs"), "--output-type", "json"], { cwd: temporary })).stdout;
  } catch (error) {
    if (typeof error.stdout !== "string" || !error.stdout.trim()) throw error;
    output = error.stdout;
  }
  const violations = JSON.parse(output).summary.violations.map(violation => violation.rule.name);
  for (const suffix of ["internal-dependencies", "builtins", "local-dependencies"]) {
    assert.ok(violations.includes("01-core-math-" + suffix), `Missing architecture gate ${suffix}`);
  }
  console.log("Forbidden type imports, builtins, and out-of-tree imports rejected");
} finally { await rm(temporary, { recursive: true, force: true }); }
