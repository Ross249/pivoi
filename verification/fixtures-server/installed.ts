import { createHash } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { verifyFixtures } from "./verify.ts";

export async function verifyInstalled(destination: string, suite: "fast" | "full", cli: string): Promise<boolean> {
  await mkdir(destination, { recursive: true });
  if ((await readdir(destination)).length) throw Error(`Verification requires an empty destination: ${destination}`);
  const lock = join(destination, ".verifying");
  await (await open(lock, "wx")).close();
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const evidence: Record<string, { bytes: number; sha256: string }> = {};
  let passed = false, diagnostic: string | undefined;
  try {
    passed = await verifyFixtures(destination, {
      cli: [cli], cassettes: join(dirname(cli), "verification/cassettes"), fast: suite === "fast",
    });
    for (const file of ["fixtures.json", "report.html", "scanpath-filmstrip.png", "statechart.mmd", "state-trace.jsonl"]) {
      const bytes = await readFile(join(destination, file));
      evidence[file] = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    }
  } catch (error) {
    diagnostic = error instanceof Error ? error.message : String(error);
    passed = false;
  } finally {
    try {
      const manifest = { schemaVersion: 1, project: "peek", suite, scope: "installed-cli", startedAt, passed, diagnostic,
        durationMs: Math.round(performance.now() - started), bun: process.versions.bun, platform: process.platform, arch: process.arch,
        gates: { fixtures: { exitCode: passed ? 0 : 1, results: "fixtures.json" } }, evidence };
      const temp = join(destination, ".manifest.tmp");
      await writeFile(temp, JSON.stringify(manifest, null, 2) + "\n");
      await rename(temp, join(destination, "verification-manifest.json"));
    } finally {
      await rm(lock, { force: true });
    }
  }
  return passed;
}
