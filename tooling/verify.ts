import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { arch, platform, release } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { autoPruneRunDir, formatBytes } from "./clean-artifacts.ts";

interface GateResult {
  exitCode: number;
  durationMs: number;
  log: string;
}

interface EvidenceEntry {
  bytes: number;
  sha256: string;
}

interface VerificationSnapshot {
  schemaVersion: number;
  project: string;
  suite: string;
  options: { formal: boolean; reviewUi: boolean };
  startedAt: string;
  passed: boolean;
  seed: number;
  environment: {
    bun: string | undefined;
    platform: NodeJS.Platform;
    architecture: string;
    osRelease: string;
    packageManager: string;
    lockSha256: string;
    leanToolchain: string;
    tlcVersion: string;
  };
  environmentSha256?: string;
  sourceSha256: string;
  gates: Record<string, GateResult>;
  evidence: Record<string, EvidenceEntry>;
  fixtures?: unknown;
  error?: string;
  durationMs?: number;
}

const project = fileURLToPath(new URL("../", import.meta.url));
const rawArgs = process.argv.slice(2);
const flags = new Set<string>();
const positional: string[] = [];
for (const arg of rawArgs) {
  if (arg.startsWith("--")) flags.add(arg);
  else positional.push(arg);
}
const allowedFlags = new Set(["--no-formal", "--no-review-ui"]);
for (const flag of flags) {
  if (!allowedFlags.has(flag)) throw new Error(`Unknown verification flag: ${flag}`);
}
const suite = positional[0] ?? "full";
if (!["fast", "full"].includes(suite)) throw new Error("Choose fast or full.");
const includeFormal = suite === "full" && !flags.has("--no-formal");
const includeReviewUi = !flags.has("--no-review-ui");
const root = resolve(positional[1] ?? join("artifacts", "verify", `${new Date().toISOString().replace(/[:.]/gu, "-")}-${process.pid}`));
const seed = Number(process.env.PIVOI_PBT_SEED ?? 20261119);
if (!Number.isSafeInteger(seed)) throw new Error("PIVOI_PBT_SEED must be an integer.");
await mkdir(root, { recursive: true });
if ((await readdir(root)).length) throw new Error(`Verification needs an empty destination: ${root}`);
const lock = join(root, ".verifying");
await (await open(lock, "wx")).close();
const start = performance.now();
const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

async function sourceDigest(): Promise<string> {
  const hash = createHash("sha256");
  async function walk(relative: string): Promise<void> {
    const entries = (await readdir(join(project, relative), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const path = join(relative, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) hash.update(path).update("\0").update(await readFile(join(project, path))).update("\0");
    }
  }
  for (const directory of ["packages", "tooling", "verification", "docs", ".github/workflows"]) await walk(directory);
  for (const file of [
    "package.json",
    "bun.lock",
    "bunfig.toml",
    "tsconfig.json",
    ".oxlintrc.json",
    "knip.json",
    "README.md",
    "AGENTS.md",
  ]) {
    hash.update(file).update(await readFile(join(project, file)));
  }
  return hash.digest("hex");
}

const scripts: [string, string[]][] = [
  ["static", ["tooling/static.ts"]],
  ["build", ["tooling/build.ts"]],
  ...(includeFormal ? [["tla", ["tooling/formal.ts", "tla"]], ["lean", ["tooling/formal.ts", "lean"]]] as [string, string[]][] : []),
  ["pbt", ["test", "./packages/01-core-math/metrics.test.ts"]],
  ["replay-protocol", ["test", "packages/04-arbiter-jev/arbiter.test.ts",
    "packages/05-orchestrator/protocol.test.ts", "verification/fixtures-server/capture-race.test.ts", "verification/fixtures-server/loading-window.test.ts", "verification/fixtures-server/grounding.test.ts", "verification/fixtures-server/visual-evidence.test.ts", "verification/fixtures-server/replay.test.ts"]],
  ["engine-cli", ["test", "packages/03-engine-saliency/saliency.test.ts",
    "packages/06-reporter/reporter.test.ts", "packages/07-cli/cli.test.ts", "verification/fixtures-server/pivoi-cli.test.ts", "verification/fixtures-server/clean-artifacts.test.ts"]],
  ["eval-unit", ["test", "verification/golden-eval/score.test.ts", "verification/fixtures-server/paint-annotation.test.ts", "verification/fixtures-server/annotation-audit.test.ts", "verification/fixtures-server/annotation-eval.test.ts", "verification/fixtures-server/optimization.test.ts"]],
  ...(includeReviewUi ? [["review-ui", ["test", "verification/golden-eval/review.test.ts", "verification/fixtures-server/review-progress.test.ts", "verification/fixtures-server/annotation-ui.test.ts"]]] as [string, string[]][] : []),
  ["fixtures", ["verification/fixtures-server/verify.ts", root, suite]],
  ["report-fuzz", ["test", "./verification/report-ui-fuzz/report.spec.ts"]],
];

const pkgManifest = JSON.parse(await readFile(join(project, "package.json"), "utf8")) as { packageManager: string };
const snapshot: VerificationSnapshot = {
  schemaVersion: 1,
  project: "pivoi",
  suite,
  options: { formal: includeFormal, reviewUi: includeReviewUi },
  startedAt: new Date().toISOString(),
  passed: false,
  seed,
  environment: {
    bun: process.versions.bun,
    platform: platform(),
    architecture: arch(),
    osRelease: release(),
    packageManager: pkgManifest.packageManager,
    lockSha256: sha(await readFile(join(project, "bun.lock"))),
    leanToolchain: (await readFile(join(project, "verification/specs/lean/lean-toolchain"), "utf8")).trim(),
    tlcVersion: "1.7.4",
  },
  sourceSha256: await sourceDigest(),
  gates: {},
  evidence: {},
};
snapshot.environmentSha256 = sha(JSON.stringify(snapshot.environment));

async function save(): Promise<void> {
  const temporary = join(root, ".manifest.tmp");
  await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`);
  await rename(temporary, join(root, "verification-manifest.json"));
}

async function gate(name: string, args: string[]): Promise<boolean> {
  const output = createWriteStream(join(root, `${name}.log`), { flags: "wx" });
  const started = performance.now();
  let exitCode = 1;
  try {
    exitCode = await new Promise<number>((resolveExit, reject) => {
      const child = spawn(process.execPath, args, {
        cwd: project,
        env: {
          ...process.env,
          PIVOI_VERIFY_DIR: root,
          PIVOI_PBT_SEED: String(seed),
          PATH: `${join(project, "node_modules/.bin")}${delimiter}${process.env.PATH ?? ""}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => {
          output.write(chunk);
          process.stdout.write(chunk);
        });
      }
      child.once("error", reject);
      child.once("close", code => resolveExit(code ?? 1));
    });
  } finally {
    await new Promise<void>((resolveEnd, reject) => {
      output.once("error", reject);
      output.end(() => resolveEnd());
    });
    snapshot.gates[name] = { exitCode, durationMs: Math.round(performance.now() - started), log: `${name}.log` };
    await save();
  }
  return exitCode === 0;
}

try {
  for (const [name, args] of scripts) {
    process.stdout.write(`\n[${name}]\n`);
    if (!(await gate(name, args))) break;
  }
  snapshot.passed = Object.keys(snapshot.gates).length === scripts.length
    && Object.values(snapshot.gates).every(result => result.exitCode === 0);
  if (snapshot.gates.fixtures) snapshot.fixtures = JSON.parse(await readFile(join(root, "fixtures.json"), "utf8"));
  if (snapshot.passed) {
    const requiredEvidence = [
      "report.html", "scanpath-filmstrip.png", "statechart.mmd", "state-trace.jsonl",
      "fixtures.json", "report-375.png", "report-1440.png",
      ...(includeReviewUi ? ["paint-1440.png", "paint-412.png"] : []),
    ];
    for (const name of requiredEvidence) {
      const data = await readFile(join(root, name));
      if (!data.length) throw new Error(`Missing evidence in ${name}`);
      snapshot.evidence[name] = { bytes: data.length, sha256: sha(data) };
    }
  }
} catch (error) {
  snapshot.passed = false;
  snapshot.error = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${snapshot.error}\n`);
} finally {
  snapshot.durationMs = Math.round(performance.now() - start);
  await save();
  await rm(lock, { force: true });
  const pruned = await autoPruneRunDir({
    categoryDir: join(project, "artifacts", "verify"),
    categoryName: "verify",
    artifactsRoot: join(project, "artifacts"),
    currentRunDir: root,
  });
  if (pruned.removed.length > 0) {
    process.stdout.write(
      `Pruned ${pruned.removed.length} old verify artifact(s) (${formatBytes(pruned.bytesReclaimed)} reclaimed).\n`,
    );
  }
  process.stdout.write(`\n${snapshot.passed ? "PASS" : "FAIL"} ${join(root, "verification-manifest.json")}\n`);
  if (!snapshot.passed) process.exitCode = 1;
}
