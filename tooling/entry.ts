import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { count, failure, success, timestampMs } from "@pivoi/contracts";
import { formatRunFolderName, main, type ExitCode, type RunOptions } from "@pivoi/cli";
import { coreMath } from "@pivoi/core-math";
import { createCaptureDriver, createClock } from "@pivoi/driver-cdp";
import { createFrameComparator, createSaliencyEngine } from "@pivoi/engine-saliency";
import { createArbiter, createLocalArbiter, defaultArbiterTemperature } from "@pivoi/arbiter-jev";
import { recordCapture, replayCapture } from "./capture-cassette.ts";
import { resolveSumModel, runEnvironmentCheck } from "./check.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const version: string = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version;
const runId = () => `${new Date().toISOString().replace(/[:.]/gu, "-")}-${process.pid}`;
const artifact = (category: string) => resolve("artifacts", category, runId());
const defaultAuditDirectory = (options: RunOptions) => {
  const home = homedir();
  const base = home ? join(home, "Downloads", "pivoi") : resolve("downloads", "pivoi");
  const stem = formatRunFolderName(options.capture.url, options.bothDevices ? "both" : (options.capture.device ?? "desktop"));
  const name = `${stem}-${randomUUID()}`;
  return join(base, options.artifacts ? name : `${name}.html`);
};

function run(bin: string, args: string[], cwd: string): Promise<ExitCode> {
  return new Promise((done) => {
    const child = spawn(bin, args, { cwd, stdio: "inherit" });
    child.once("error", (error) => {
      process.stderr.write(`${error.message}\n`);
      done(1);
    });
    child.once("close", (code) => done(code === 0 ? 0 : 1));
  });
}

function auditArbiter(options: RunOptions, directory: string) {
  if (options.mode === "off") return createLocalArbiter();
  const mockEndpoint = process.env.PIVOI_JEV_MOCK_ENDPOINT
    ? new URL(process.env.PIVOI_JEV_MOCK_ENDPOINT)
    : undefined;
  if (
    mockEndpoint &&
    (mockEndpoint.protocol !== "http:" ||
      mockEndpoint.hostname !== "127.0.0.1" ||
      mockEndpoint.username ||
      mockEndpoint.password)
  ) {
    throw new Error("Fixture Jev endpoint must be HTTP on 127.0.0.1.");
  }
  const exportedKey = process.env.JEV_API_KEY?.trim();
  if (options.mode === "on" && !mockEndpoint && !exportedKey) {
    throw new Error(
      'JEV_API_KEY is not set.\nRun: export JEV_API_KEY="your-api-key"\nOr run locally without Jev using --jev-mode=OFF (default).',
    );
  }
  const apiKey = mockEndpoint ? "fixture-no-secret" : exportedKey;
  const temperature = Number(process.env.PIVOI_JEV_TEMPERATURE ?? defaultArbiterTemperature);
  if (!Number.isFinite(temperature) || temperature <= 0) {
    throw new Error("PIVOI_JEV_TEMPERATURE must be a positive number.");
  }
  const jevTimeoutMs = Number(process.env.PIVOI_JEV_TIMEOUT_MS ?? 6000);
  if (!Number.isFinite(jevTimeoutMs) || jevTimeoutMs < 100 || jevTimeoutMs > 30000) {
    throw new Error("PIVOI_JEV_TIMEOUT_MS must be between 100 and 30000.");
  }
  return createArbiter({
    directory,
    record: options.record,
    temperature,
    timeoutMs: timestampMs(mockEndpoint ? 180 : jevTimeoutMs),
    ...(apiKey ? { apiKey } : {}),
    ...(mockEndpoint ? { endpoint: mockEndpoint.href } : {}),
  });
}

const environment: Parameters<typeof main>[1] = {
  version,
  mcp: async () => (await import("./mcp.ts")).serveMcp(environment),
  directory: defaultAuditDirectory,
  stdout: (value) => {
    process.stdout.write(value);
  },
  stderr: (value) => {
    process.stderr.write(value);
  },
  terminal: {
    isTTY: process.stderr.isTTY === true && process.stdout.isTTY === true,
    columns: () => count(process.stderr.columns ?? 80),
    rows: () => count(process.stderr.rows ?? 24),
    write: (chunk) => {
      process.stderr.write(chunk);
    },
    interval: (ms, callback) => {
      const id = setInterval(callback, ms);
      return () => clearInterval(id);
    },
    onInterrupt: (callback) => {
      const handle = (signal: NodeJS.Signals) => {
        callback();
        process.exit(signal === "SIGTERM" ? 143 : 130);
      };
      process.once("exit", callback);
      process.once("SIGINT", handle);
      process.once("SIGTERM", handle);
      return () => {
        process.off("exit", callback);
        process.off("SIGINT", handle);
        process.off("SIGTERM", handle);
      };
    },
  },
  check: (setup, withModel) => runEnvironmentCheck(root, setup, withModel),
  async ports(options) {
    const clock = createClock();
    const directory =
      options.cassettes ??
      process.env.PIVOI_CASSETTE_DIR ??
      (options.recapture ? resolve(root, "verification/cassettes") : resolve("artifacts/cassettes"));
    const arbiter = auditArbiter(options, directory);
    const model = options.saliency === "heuristic" ? undefined : resolveSumModel(root, options.model);
    const resolvedSaliency = options.saliency === "auto" ? (model ? "sum" : "heuristic") : options.saliency;
    const captureDriver = () =>
      createCaptureDriver(clock, options.filterTailNoise ? createFrameComparator() : undefined);
    const capture =
      options.mode === "replay" && !options.recapture
        ? replayCapture(directory, options.filterTailNoise)
        : options.record
          ? recordCapture(directory, captureDriver(), options.filterTailNoise)
          : captureDriver();
    return {
      clock,
      capture,
      saliency: createSaliencyEngine({
        kind: resolvedSaliency,
        path: model?.path,
        requireModel: Boolean(options.model),
        attentionDecay: options.attentionDecay,
      }),
      arbiter,
      math: coreMath,
    };
  },
  async open(path) {
    const executable =
      process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
    const target = resolve(path);
    const code = await run(executable, [target], process.cwd());
    return code === 0
      ? success(true)
      : failure("REPORT_WRITE_FAILED", `Could not open ${target}.`);
  },
  async review(options) {
    const assets = resolve(root, "verification/golden-eval");
    const reviewModule = new URL("../dist/review-app.mjs", import.meta.url);
    if (!existsSync(reviewModule)) throw new Error("Build the Pivoi source checkout to run review.");
    const { writeBundle, serveReview }: typeof import("../verification/golden-eval/review-app.ts") =
      await import(reviewModule.href);
    const folder = options.corpus ? resolve(options.corpus) : assets;
    const client = resolve(root, "dist/review-client.js");
    const executable =
      process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
    if (options.bundle) {
      const file = await writeBundle(folder, client, options.out ?? "review.html", assets, options.annotations);
      process.stdout.write(`${file}\n`);
      return options.open ? run(executable, [file], process.cwd()) : 0;
    }
    const { server, url } = await serveReview(folder, client, options.port, assets, options.annotations);
    process.stdout.write(`${url}\n`);
    if (options.open) await run(executable, [url], process.cwd());
    const close = () => server.close();
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
    await new Promise<void>((done) => server.once("close", done));
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
    return 0;
  },
  async verify(suite, directory) {
    const destination = directory ? resolve(directory) : artifact("verify");
    const verifyScript = resolve(root, "tooling/verify.ts");
    if (!existsSync(verifyScript)) throw new Error("Run self-verify from the Pivoi source checkout.");
    return run(process.versions.bun ? process.execPath : "bun", [verifyScript, suite, destination], root);
  },
};

process.exitCode = await main(process.argv.slice(2), environment);
