import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  autoPruneRunDir,
  cleanArtifacts,
  parseKeepEnv,
  type CleanArtifactsReport,
} from "../../tooling/clean-artifacts.ts";

const execFileAsync = promisify(execFile);

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function writeSizedFile(filePath: string, bytes: number, contentChar = "a"): Promise<void> {
  await writeFile(filePath, contentChar.repeat(bytes), "utf8");
}

async function createRunDir(
  parentDir: string,
  name: string,
  mtimeSeconds: number,
  files: Record<string, number | string>,
): Promise<string> {
  const dir = join(parentDir, name);
  await mkdir(dir, { recursive: true });
  for (const [rel, spec] of Object.entries(files)) {
    const filePath = join(dir, rel);
    await mkdir(join(filePath, ".."), { recursive: true });
    if (typeof spec === "number") {
      await writeSizedFile(filePath, spec);
    } else {
      await writeFile(filePath, spec, "utf8");
    }
  }
  const timestamp = new Date(mtimeSeconds * 1000);
  await utimes(dir, timestamp, timestamp);
  return dir;
}

test("ART-1 retains newest keep runs in verify/eval, removes .DS_Store, and computes reclaimed bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pivoi-clean-art1-"));
  try {
    await writeSizedFile(join(dir, ".DS_Store"), 64);
    const verifyDir = join(dir, "verify");
    const evalDir = join(dir, "eval");
    await mkdir(verifyDir, { recursive: true });
    await mkdir(evalDir, { recursive: true });
    await writeSizedFile(join(verifyDir, ".DS_Store"), 32);

    const verifyOld = await createRunDir(verifyDir, "run-old", 1_700_000_100, { "log.txt": 200 });
    const verifyMid = await createRunDir(verifyDir, "run-mid", 1_700_000_200, { "log.txt": 300 });
    const verifyNew = await createRunDir(verifyDir, "run-new", 1_700_000_300, { "log.txt": 400 });

    const evalOld = await createRunDir(evalDir, "eval-old", 1_700_000_100, { "calibration.json": 150 });
    const evalNew = await createRunDir(evalDir, "eval-new", 1_700_000_200, { "calibration.json": 250 });

    const report = await cleanArtifacts({ artifactsDir: dir, keep: 1 });

    assert.equal(report.dryRun, false);
    assert.equal(report.bytesReclaimed, 64 + 32 + 200 + 300 + 150);
    assert.equal(await exists(join(dir, ".DS_Store")), false);
    assert.equal(await exists(join(verifyDir, ".DS_Store")), false);
    assert.equal(await exists(verifyOld), false);
    assert.equal(await exists(verifyMid), false);
    assert.equal(await exists(verifyNew), true);
    assert.equal(await exists(evalOld), false);
    assert.equal(await exists(evalNew), true);
    assert.deepEqual(
      report.kept.map((item) => item.relativePath).sort(),
      ["eval/eval-new", "verify/run-new"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ART-2 skips directories containing .verifying locks even with all=true", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pivoi-clean-art2-"));
  try {
    const verifyActive = await createRunDir(join(dir, "verify"), "run-active", 1_700_000_100, {
      ".verifying": "",
      "out.log": 100,
    });
    const verifyDone = await createRunDir(join(dir, "verify"), "run-done", 1_700_000_200, {
      "out.log": 120,
    });
    const adhocLocked = await createRunDir(join(dir, "custom"), "locked-sub", 1_700_000_100, {
      ".verifying": "",
      "state.bin": 50,
    });
    const adhocStale = await createRunDir(join(dir, "custom"), "stale-sub", 1_700_000_200, {
      "tmp.bin": 80,
    });

    const report = await cleanArtifacts({ artifactsDir: dir, all: true });

    assert.equal(await exists(verifyActive), true);
    assert.equal(await exists(adhocLocked), true);
    assert.equal(await exists(verifyDone), false);
    assert.equal(await exists(adhocStale), false);
    assert.equal(report.bytesReclaimed, 120 + 80);
    assert.deepEqual(
      report.skippedLocked.map((item) => item.relativePath).sort(),
      ["custom/locked-sub", "verify/run-active"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ART-3 preserves recorded cassettes by default while removing scratch runs, and deletes them with includeCassettes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pivoi-clean-art3-"));
  try {
    const cassettesDir = await createRunDir(dir, "cassettes", 1_700_000_100, { "live.json": 120 });
    const baseline = await createRunDir(join(dir, "eval-v2"), "live-baseline", 1_700_000_200, {
      "calibration.json": 40,
      "cassettes/c1.json": 90,
    });
    const scratch = await createRunDir(join(dir, "eval-v2"), "scratch-run", 1_700_000_300, {
      "notes.json": 110,
    });
    const compareTmp = await createRunDir(dir, "compare-tmp", 1_700_000_300, {
      "index.html": 130,
    });
    const liveEval = await createRunDir(join(dir, "eval"), "live-run", 1_700_000_100, {
      "cassettes/c2.json": 75,
    });
    const offlineEval = await createRunDir(join(dir, "eval"), "offline-run", 1_700_000_200, {
      "calibration.json": 60,
    });

    const first = await cleanArtifacts({ artifactsDir: dir, keep: 1 });
    assert.equal(first.bytesReclaimed, 110 + 130);
    assert.equal(await exists(cassettesDir), true);
    assert.equal(await exists(baseline), true);
    assert.equal(await exists(scratch), false);
    assert.equal(await exists(compareTmp), false);
    assert.equal(await exists(liveEval), true);
    assert.equal(await exists(offlineEval), true);

    const second = await cleanArtifacts({ artifactsDir: dir, keep: 0, includeCassettes: true });
    assert.equal(second.bytesReclaimed, 120 + 40 + 90 + 75 + 60);
    assert.equal(await exists(cassettesDir), false);
    assert.equal(await exists(baseline), false);
    assert.equal(await exists(join(dir, "eval-v2")), false);
    assert.equal(await exists(join(dir, "eval")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ART-4 dryRun reports exact removals without deleting files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pivoi-clean-art4-"));
  try {
    const runOld = await createRunDir(join(dir, "verify"), "run-old", 1_700_000_100, { "a.log": 256 });
    const runNew = await createRunDir(join(dir, "verify"), "run-new", 1_700_000_200, { "b.log": 512 });
    const scratch = join(dir, "scratch.txt");
    await writeSizedFile(scratch, 42);

    const report = await cleanArtifacts({ artifactsDir: dir, keep: 1, dryRun: true });
    assert.equal(report.dryRun, true);
    assert.equal(report.bytesReclaimed, 256 + 42);
    assert.deepEqual(
      report.removed.map((item) => item.relativePath).sort(),
      ["scratch.txt", "verify/run-old"],
    );
    assert.equal(await exists(runOld), true);
    assert.equal(await exists(runNew), true);
    assert.equal(await exists(scratch), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ART-5 parseKeepEnv and autoPruneRunDir preserve currentRunDir, honor keep=0, and ignore unmanaged paths", async () => {
  assert.equal(parseKeepEnv(undefined, 2), 2);
  assert.equal(parseKeepEnv("", 3), 3);
  assert.equal(parseKeepEnv("0", 2), 0);
  assert.equal(parseKeepEnv("4", 2), 4);
  for (const invalid of ["abc", "-1", "1.5", "2 runs"]) {
    assert.throws(() => parseKeepEnv(invalid, 2), /Invalid keep count/u);
  }

  const dir = await mkdtemp(join(tmpdir(), "pivoi-clean-art5-"));
  try {
    const verifyDir = join(dir, "verify");
    const r1 = await createRunDir(verifyDir, "r1-oldest", 1_700_000_100, { "a.log": 100 });
    const r2 = await createRunDir(verifyDir, "r2-mid", 1_700_000_200, { "a.log": 110 });
    const r3 = await createRunDir(verifyDir, "r3-newer", 1_700_000_300, { "a.log": 120 });
    const r4 = await createRunDir(verifyDir, "r4-newest", 1_700_000_400, { "a.log": 130 });

    const noopOutside = await autoPruneRunDir({
      categoryDir: verifyDir,
      categoryName: "verify",
      artifactsRoot: dir,
      currentRunDir: join(dir, "other", "custom-out"),
      keep: 1,
    });
    assert.equal(noopOutside.removed.length, 0);

    const disabled = await autoPruneRunDir({
      categoryDir: verifyDir,
      categoryName: "verify",
      artifactsRoot: dir,
      currentRunDir: r1,
      keep: 0,
    });
    assert.equal(disabled.removed.length, 0);

    const pruned = await autoPruneRunDir({
      categoryDir: verifyDir,
      categoryName: "verify",
      artifactsRoot: dir,
      currentRunDir: r1,
      keep: 2,
    });
    assert.equal(await exists(r1), true);
    assert.equal(await exists(r4), true);
    assert.equal(await exists(r2), false);
    assert.equal(await exists(r3), false);
    assert.equal(pruned.bytesReclaimed, 110 + 120);

    const missing = await autoPruneRunDir({
      categoryDir: join(dir, "missing-category"),
      categoryName: "eval",
      artifactsRoot: dir,
      currentRunDir: join(dir, "missing-category", "one"),
      keep: 2,
    });
    assert.equal(missing.removed.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ART-6 CLI supports --dry-run/--json/--keep/--all/--help and rejects unsafe --dir and invalid --keep", async () => {
  await assert.rejects(() => cleanArtifacts({ artifactsDir: resolve(".") }), /unsafe directory/u);

  const dir = await mkdtemp(join(tmpdir(), "pivoi-clean-art6-"));
  try {
    const r1 = await createRunDir(join(dir, "verify"), "r1", 1_700_000_100, { "m.json": 100 });
    const r2 = await createRunDir(join(dir, "verify"), "r2", 1_700_000_200, { "m.json": 200 });

    const help = await execFileAsync(process.execPath, ["tooling/clean-artifacts.ts", "--help"]);
    assert.match(help.stdout, /--dry-run/u);
    assert.match(help.stdout, /PIVOI_KEEP_ARTIFACTS/u);

    const dry = await execFileAsync(process.execPath, [
      "tooling/clean-artifacts.ts",
      "--dir",
      dir,
      "--keep",
      "1",
      "--dry-run",
      "--json",
    ]);
    const dryJson = JSON.parse(dry.stdout) as CleanArtifactsReport;
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.bytesReclaimed, 100);
    assert.equal(await exists(r1), true);
    assert.equal(await exists(r2), true);

    await execFileAsync(process.execPath, ["tooling/clean-artifacts.ts", "--dir", dir, "--all"]);
    assert.equal(await exists(r1), false);
    assert.equal(await exists(r2), false);

    const unsafeExit = await execFileAsync(process.execPath, [
      "tooling/clean-artifacts.ts",
      "--dir",
      ".",
    ]).then(
      () => ({ code: 0, stderr: "" }),
      (error: { code: number; stderr: string }) => error,
    );
    assert.notEqual(unsafeExit.code, 0);
    assert.match(unsafeExit.stderr, /unsafe directory/iu);

    const invalidKeep = await execFileAsync(process.execPath, [
      "tooling/clean-artifacts.ts",
      "--dir",
      dir,
      "--keep=-2",
    ]).then(
      () => ({ code: 0, stderr: "" }),
      (error: { code: number; stderr: string }) => error,
    );
    assert.notEqual(invalidKeep.code, 0);
    assert.match(invalidKeep.stderr, /Invalid keep count/u);

    const nonNumericKeep = await execFileAsync(process.execPath, [
      "tooling/clean-artifacts.ts",
      "--dir",
      dir,
      "--keep",
      "abc",
    ]).then(
      () => ({ code: 0, stderr: "" }),
      (error: { code: number; stderr: string }) => error,
    );
    assert.notEqual(nonNumericKeep.code, 0);
    assert.match(nonNumericKeep.stderr, /Invalid keep count/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
