import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolveDone, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", code => (code === 0 ? resolveDone() : reject(new Error(`${command} exited with ${code}`))));
  });
}

const toolCache = resolve(".cache/pivoi-tools");
try {
  switch (process.argv[2]) {
    case "tla": {
      const jar = resolve(process.env.PIVOI_TLC_JAR ?? join(toolCache, "tla2tools.jar"));
      const sha = createHash("sha256").update(await readFile(jar)).digest("hex");
      if (sha !== "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88") {
        throw new Error("TLC 1.7.4 checksum mismatch.");
      }
      const scratch = await mkdtemp(join(tmpdir(), "pivoi-tlc-"));
      try {
        await run(
          "java",
          [
            "-XX:+UseParallelGC", "-Xmx1g", "-cp", jar, "tlc2.TLC",
            "-workers", "2", "-fp", "0", "-seed", "20261119",
            "-metadir", scratch, "-config", "CapturePipeline.cfg", "CapturePipeline.tla",
          ],
          resolve("verification/specs/tla"),
        );
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
      break;
    }
    case "lean": {
      const project = resolve("verification/specs/lean");
      const lean = await readFile(join(project, "MetricsInvariants.lean"), "utf8");
      if (/\b(?:sorry|admit|axiom)\b/u.test(lean)) {
        throw new Error("Remove incomplete proofs and axioms before running the Lean gate.");
      }
      const home = join(toolCache, "elan");
      const lake = join(home, "bin/lake");
      if (existsSync(lake)) await run(lake, ["build"], project, { ...process.env, ELAN_HOME: home });
      else await run("lake", ["build"], project);
      break;
    }
    default:
      throw new Error("Expected tla or lean.");
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\nFormal toolchains can be prepared with bun run setup:formal.\n`);
  process.exitCode = 1;
}
