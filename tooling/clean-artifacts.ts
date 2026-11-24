import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const defaultCliKeepRuns = 1;
export const defaultAutoKeepRuns = 2;

const projectRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));

export interface CleanArtifactsOptions {
  artifactsDir?: string | undefined;
  keep?: number | undefined;
  all?: boolean | undefined;
  includeCassettes?: boolean | undefined;
  dryRun?: boolean | undefined;
  preservePaths?: readonly string[] | undefined;
}

export interface CleanArtifactsEntry {
  path: string;
  relativePath: string;
  bytes: number;
  reason: string;
}

export interface CleanArtifactsReport {
  artifactsDir: string;
  dryRun: boolean;
  removed: CleanArtifactsEntry[];
  kept: CleanArtifactsEntry[];
  skippedLocked: CleanArtifactsEntry[];
  bytesReclaimed: number;
}

export interface PruneCategoryOptions {
  categoryDir: string;
  categoryName: string;
  artifactsRoot: string;
  keep: number;
  all?: boolean | undefined;
  includeCassettes?: boolean | undefined;
  dryRun?: boolean | undefined;
  preservePaths?: readonly string[] | undefined;
}

export interface AutoPruneRunOptions {
  categoryDir: string;
  categoryName: string;
  artifactsRoot: string;
  currentRunDir: string;
  keep?: number | undefined;
  preserveCassettes?: boolean | undefined;
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function lstatIfExists(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
}

async function readDirIfExists(dir: string): Promise<Dirent[] | null> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
}

function assertSafeArtifactsDir(resolvedDir: string): void {
  if (
    dirname(resolvedDir) === resolvedDir ||
    resolvedDir === projectRoot ||
    projectRoot.startsWith(resolvedDir + sep)
  ) {
    throw Error(`Refusing to clean unsafe directory: ${resolvedDir}`);
  }
}

function validateNonNegativeInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw Error(`${label} must be a non-negative integer.`);
  }
  return value;
}

/** Parse PIVOI_KEEP_ARTIFACTS (empty uses fallback; 0 disables auto-pruning). */
export function parseKeepEnv(raw: string | undefined, fallback = defaultAutoKeepRuns): number {
  validateNonNegativeInt(fallback, "Fallback keep count");
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw Error(`Invalid keep count "${raw}": expected a non-negative integer.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw Error(`Invalid keep count "${raw}": value is too large.`);
  }
  return parsed;
}

/** Format byte counts in human-readable IEC units. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  const unit = units[unitIndex] ?? "B";
  return unitIndex === 0 ? `${Math.round(value)} ${unit}` : `${value.toFixed(1)} ${unit}`;
}

async function measureBytes(target: string): Promise<number> {
  const stats = await lstatIfExists(target);
  if (!stats) return 0;
  if (!stats.isDirectory()) return stats.size;
  const entries = await readDirIfExists(target);
  if (!entries) return 0;
  let total = 0;
  for (const entry of entries) {
    total += await measureBytes(join(target, entry.name));
  }
  return total;
}

async function removePath(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function hasActiveLock(target: string): Promise<boolean> {
  if (basename(target) === ".verifying") return true;
  const stats = await lstatIfExists(target);
  if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) return false;
  const entries = await readDirIfExists(target);
  if (!entries) return false;
  for (const entry of entries) {
    if (entry.name === ".verifying") return true;
    if (entry.isDirectory() && (await hasActiveLock(join(target, entry.name)))) {
      return true;
    }
  }
  return false;
}

async function hasJsonFile(dir: string): Promise<boolean> {
  const entries = await readDirIfExists(dir);
  if (!entries) return false;
  return entries.some((entry) => entry.isFile() && entry.name.endsWith(".json"));
}

async function isDirectCassetteStore(dir: string): Promise<boolean> {
  const stats = await lstatIfExists(dir);
  if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) return false;
  if (basename(dir) === "cassettes" && (await hasJsonFile(dir))) return true;
  const nested = join(dir, "cassettes");
  const nestedStats = await lstatIfExists(nested);
  return Boolean(
    nestedStats && !nestedStats.isSymbolicLink() && nestedStats.isDirectory() && (await hasJsonFile(nested)),
  );
}

async function containsCassetteStore(dir: string): Promise<boolean> {
  if (await isDirectCassetteStore(dir)) return true;
  const entries = await readDirIfExists(dir);
  if (!entries) return false;
  for (const entry of entries) {
    if (entry.isDirectory() && (await containsCassetteStore(join(dir, entry.name)))) {
      return true;
    }
  }
  return false;
}

function hasPreservedDescendant(dir: string, preserveSet: Set<string>): boolean {
  const prefix = dir + sep;
  for (const candidate of preserveSet) {
    if (candidate === dir || candidate.startsWith(prefix)) return true;
  }
  return false;
}

function createEmptyReport(artifactsDir: string, dryRun: boolean): CleanArtifactsReport {
  return {
    artifactsDir,
    dryRun,
    removed: [],
    kept: [],
    skippedLocked: [],
    bytesReclaimed: 0,
  };
}

function mergeReport(target: CleanArtifactsReport, addition: CleanArtifactsReport): void {
  target.removed.push(...addition.removed);
  target.kept.push(...addition.kept);
  target.skippedLocked.push(...addition.skippedLocked);
  target.bytesReclaimed += addition.bytesReclaimed;
}

async function recordRemoved(
  report: CleanArtifactsReport,
  resolvedRoot: string,
  targetPath: string,
  reason: string,
  dryRun: boolean,
): Promise<void> {
  const bytes = await measureBytes(targetPath);
  if (!dryRun) await removePath(targetPath);
  report.removed.push({
    path: targetPath,
    relativePath: relative(resolvedRoot, targetPath) || ".",
    bytes,
    reason,
  });
  report.bytesReclaimed += bytes;
}

async function recordKept(
  report: CleanArtifactsReport,
  resolvedRoot: string,
  targetPath: string,
  reason: string,
): Promise<void> {
  const bytes = await measureBytes(targetPath);
  report.kept.push({
    path: targetPath,
    relativePath: relative(resolvedRoot, targetPath) || ".",
    bytes,
    reason,
  });
}

async function recordLocked(
  report: CleanArtifactsReport,
  resolvedRoot: string,
  targetPath: string,
): Promise<void> {
  const bytes = await measureBytes(targetPath);
  report.skippedLocked.push({
    path: targetPath,
    relativePath: relative(resolvedRoot, targetPath) || ".",
    bytes,
    reason: "active .verifying lock",
  });
}

async function removeIfEmptyDir(dir: string, dryRun: boolean): Promise<void> {
  if (dryRun) return;
  const remaining = await readDirIfExists(dir);
  if (remaining && remaining.length === 0) {
    await removePath(dir);
  }
}

/** Prune expired run directories inside a managed artifacts category directory. */
export async function pruneCategoryRuns(options: PruneCategoryOptions): Promise<CleanArtifactsReport> {
  const keep = validateNonNegativeInt(options.keep, "keep");
  const all = options.all ?? false;
  const includeCassettes = options.includeCassettes ?? false;
  const dryRun = options.dryRun ?? false;
  const resolvedRoot = resolve(options.artifactsRoot);
  const resolvedCategory = resolve(options.categoryDir);
  assertSafeArtifactsDir(resolvedRoot);

  const report = createEmptyReport(resolvedRoot, dryRun);
  const entries = await readDirIfExists(resolvedCategory);
  if (!entries) return report;

  const preserveSet = new Set((options.preservePaths ?? []).map((p) => resolve(p)));
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name, "en"));

  interface CandidateRun {
    path: string;
    relativePath: string;
    bytes: number;
    mtimeMs: number;
    name: string;
  }
  const candidates: CandidateRun[] = [];

  for (const entry of sorted) {
    const entryPath = join(resolvedCategory, entry.name);
    if (entry.name === ".DS_Store") {
      await recordRemoved(report, resolvedRoot, entryPath, "OS metadata", dryRun);
      continue;
    }
    if (await hasActiveLock(entryPath)) {
      await recordLocked(report, resolvedRoot, entryPath);
      continue;
    }
    const isPreserved = preserveSet.has(entryPath);
    if (!isPreserved && !all && !includeCassettes && (await containsCassetteStore(entryPath))) {
      await recordKept(
        report,
        resolvedRoot,
        entryPath,
        "recorded cassettes (pass --include-cassettes or --all to remove)",
      );
      continue;
    }
    const stats = await lstatIfExists(entryPath);
    if (!stats) continue;
    const bytes = await measureBytes(entryPath);
    candidates.push({
      path: entryPath,
      relativePath: relative(resolvedRoot, entryPath) || entry.name,
      bytes,
      mtimeMs: stats.mtimeMs,
      name: entry.name,
    });
  }

  const pinned = candidates.filter((candidate) => preserveSet.has(candidate.path));
  const unpinned = candidates
    .filter((candidate) => !preserveSet.has(candidate.path))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name, "en"));

  for (const run of pinned) {
    report.kept.push({
      path: run.path,
      relativePath: run.relativePath,
      bytes: run.bytes,
      reason: "preserved",
    });
  }

  const slots = all ? 0 : Math.max(0, keep - pinned.length);
  for (const run of unpinned.slice(0, slots)) {
    report.kept.push({
      path: run.path,
      relativePath: run.relativePath,
      bytes: run.bytes,
      reason: `latest ${options.categoryName} run (keep=${keep})`,
    });
  }

  for (const run of unpinned.slice(slots)) {
    if (!dryRun) await removePath(run.path);
    report.removed.push({
      path: run.path,
      relativePath: run.relativePath,
      bytes: run.bytes,
      reason: all ? `${options.categoryName} run (--all)` : `expired ${options.categoryName} run (keep=${keep})`,
    });
    report.bytesReclaimed += run.bytes;
  }

  await removeIfEmptyDir(resolvedCategory, dryRun);
  return report;
}

/** Auto-prune sibling runs after a verify or eval command completes. */
export async function autoPruneRunDir(options: AutoPruneRunOptions): Promise<CleanArtifactsReport> {
  const resolvedRoot = resolve(options.artifactsRoot);
  assertSafeArtifactsDir(resolvedRoot);
  const resolvedCategory = resolve(options.categoryDir);
  const resolvedCurrent = resolve(options.currentRunDir);
  const keep =
    options.keep !== undefined
      ? validateNonNegativeInt(options.keep, "keep")
      : parseKeepEnv(process.env.PIVOI_KEEP_ARTIFACTS, defaultAutoKeepRuns);

  if (keep === 0 || dirname(resolvedCurrent) !== resolvedCategory) {
    return createEmptyReport(resolvedRoot, false);
  }

  return pruneCategoryRuns({
    categoryDir: resolvedCategory,
    categoryName: options.categoryName,
    artifactsRoot: resolvedRoot,
    keep,
    all: false,
    includeCassettes: !(options.preserveCassettes ?? false),
    dryRun: false,
    preservePaths: [resolvedCurrent],
  });
}

async function cleanAdHocEntry(
  report: CleanArtifactsReport,
  resolvedRoot: string,
  entryPath: string,
  options: { all: boolean; includeCassettes: boolean; dryRun: boolean; preserveSet: Set<string> },
): Promise<void> {
  const { all, includeCassettes, dryRun, preserveSet } = options;
  const resolvedEntry = resolve(entryPath);

  if (basename(resolvedEntry) === ".DS_Store") {
    await recordRemoved(report, resolvedRoot, resolvedEntry, "OS metadata", dryRun);
    return;
  }

  if (preserveSet.has(resolvedEntry)) {
    await recordKept(report, resolvedRoot, resolvedEntry, "preserved");
    return;
  }

  const stats = await lstatIfExists(resolvedEntry);
  if (!stats) return;

  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    await recordRemoved(report, resolvedRoot, resolvedEntry, "temporary artifact", dryRun);
    return;
  }

  const directLock = await lstatIfExists(join(resolvedEntry, ".verifying"));
  if (directLock !== null) {
    await recordLocked(report, resolvedRoot, resolvedEntry);
    return;
  }

  const nestedLock = await hasActiveLock(resolvedEntry);
  if (!nestedLock && !all && !includeCassettes && (await isDirectCassetteStore(resolvedEntry))) {
    await recordKept(
      report,
      resolvedRoot,
      resolvedEntry,
      "recorded cassettes (pass --include-cassettes or --all to remove)",
    );
    return;
  }

  const needsRecursion =
    nestedLock ||
    hasPreservedDescendant(resolvedEntry, preserveSet) ||
    (!all && !includeCassettes && (await containsCassetteStore(resolvedEntry)));

  if (needsRecursion) {
    const children = await readDirIfExists(resolvedEntry);
    if (!children) return;
    const sorted = [...children].sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const child of sorted) {
      await cleanAdHocEntry(report, resolvedRoot, join(resolvedEntry, child.name), options);
    }
    await removeIfEmptyDir(resolvedEntry, dryRun);
    return;
  }

  await recordRemoved(report, resolvedRoot, resolvedEntry, "temporary artifact", dryRun);
}

/** Clean stale artifacts under artifactsDir while protecting active locks and recorded cassettes. */
export async function cleanArtifacts(options: CleanArtifactsOptions = {}): Promise<CleanArtifactsReport> {
  const resolvedDir = resolve(options.artifactsDir ?? join(projectRoot, "artifacts"));
  assertSafeArtifactsDir(resolvedDir);
  const keep = validateNonNegativeInt(options.keep ?? defaultCliKeepRuns, "keep");
  const all = options.all ?? false;
  const includeCassettes = options.includeCassettes ?? false;
  const dryRun = options.dryRun ?? false;
  const preserveSet = new Set((options.preservePaths ?? []).map((p) => resolve(p)));

  const report = createEmptyReport(resolvedDir, dryRun);
  const entries = await readDirIfExists(resolvedDir);
  if (!entries) return report;

  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name, "en"));
  for (const entry of sorted) {
    const entryPath = join(resolvedDir, entry.name);
    if (entry.name === ".DS_Store") {
      await recordRemoved(report, resolvedDir, entryPath, "OS metadata", dryRun);
      continue;
    }

    if (entry.name === "verify" && entry.isDirectory()) {
      const verifyReport = await pruneCategoryRuns({
        categoryDir: entryPath,
        categoryName: "verify",
        artifactsRoot: resolvedDir,
        keep,
        all,
        includeCassettes: true,
        dryRun,
        preservePaths: options.preservePaths,
      });
      mergeReport(report, verifyReport);
      continue;
    }

    if (entry.name === "eval" && entry.isDirectory()) {
      const evalReport = await pruneCategoryRuns({
        categoryDir: entryPath,
        categoryName: "eval",
        artifactsRoot: resolvedDir,
        keep,
        all,
        includeCassettes: all || includeCassettes,
        dryRun,
        preservePaths: options.preservePaths,
      });
      mergeReport(report, evalReport);
      continue;
    }

    if (entry.name === "cassettes" && entry.isDirectory()) {
      if (await hasActiveLock(entryPath)) {
        await recordLocked(report, resolvedDir, entryPath);
      } else if (preserveSet.has(resolve(entryPath))) {
        await recordKept(report, resolvedDir, entryPath, "preserved");
      } else if (!all && !includeCassettes) {
        await recordKept(
          report,
          resolvedDir,
          entryPath,
          "recorded cassettes (pass --include-cassettes or --all to remove)",
        );
      } else {
        await recordRemoved(report, resolvedDir, entryPath, "cassettes", dryRun);
      }
      continue;
    }

    await cleanAdHocEntry(report, resolvedDir, entryPath, {
      all,
      includeCassettes,
      dryRun,
      preserveSet,
    });
  }

  return report;
}

function printHelp(): void {
  process.stdout.write(
    [
      "Usage: bun run clean:artifacts [options]",
      "",
      "Options:",
      "  -k, --keep <N>           Keep the newest N verify/eval runs (default: 1)",
      "  -n, --dry-run            Show what would be removed without deleting files",
      "  -a, --all                Remove everything under artifacts/ (including cassettes), except active locks",
      "      --include-cassettes  Also remove recorded cassette directories while applying --keep",
      "      --dir <path>         Target an alternate artifacts directory",
      "      --json               Output machine-readable JSON",
      "  -h, --help               Show this help message",
      "",
      "Environment:",
      "  PIVOI_KEEP_ARTIFACTS     Number of verify/eval runs kept automatically after runs (default: 2; 0 disables auto-prune)",
      "",
    ].join("\n"),
  );
}

function formatTextReport(report: CleanArtifactsReport): string {
  const lines: string[] = [];
  const heading = report.dryRun ? "Dry run" : "Cleaned";
  lines.push(`${heading}: ${report.artifactsDir}`);

  if (report.removed.length > 0) {
    lines.push(`${report.dryRun ? "Would remove" : "Removed"} (${report.removed.length}):`);
    for (const item of report.removed) {
      lines.push(`  - ${item.relativePath} (${formatBytes(item.bytes)}) [${item.reason}]`);
    }
  } else {
    lines.push(report.dryRun ? "Would remove: nothing." : "Removed: nothing.");
  }

  if (report.kept.length > 0) {
    lines.push(`Kept (${report.kept.length}):`);
    for (const item of report.kept) {
      lines.push(`  - ${item.relativePath} (${formatBytes(item.bytes)}) [${item.reason}]`);
    }
  }

  if (report.skippedLocked.length > 0) {
    lines.push(`Skipped active locks (${report.skippedLocked.length}):`);
    for (const item of report.skippedLocked) {
      lines.push(`  - ${item.relativePath} (${formatBytes(item.bytes)}) [${item.reason}]`);
    }
  }

  lines.push(
    `${report.dryRun ? "Reclaimable" : "Reclaimed"}: ${formatBytes(report.bytesReclaimed)}`,
  );
  return lines.join("\n") + "\n";
}

async function runCli(argv: string[]): Promise<number> {
  let values: {
    keep?: string | undefined;
    "dry-run"?: boolean | undefined;
    all?: boolean | undefined;
    "include-cassettes"?: boolean | undefined;
    dir?: string | undefined;
    json?: boolean | undefined;
    help?: boolean | undefined;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        keep: { type: "string", short: "k", default: String(defaultCliKeepRuns) },
        "dry-run": { type: "boolean", short: "n", default: false },
        all: { type: "boolean", short: "a", default: false },
        "include-cassettes": { type: "boolean", default: false },
        dir: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  if (values.help) {
    printHelp();
    return 0;
  }

  let keep: number;
  try {
    keep = parseKeepEnv(values.keep, defaultCliKeepRuns);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  let report: CleanArtifactsReport;
  try {
    report = await cleanArtifacts({
      ...(values.dir !== undefined ? { artifactsDir: values.dir } : {}),
      keep,
      all: values.all ?? false,
      includeCassettes: values["include-cassettes"] ?? false,
      dryRun: values["dry-run"] ?? false,
    });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(formatTextReport(report));
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2));
}
