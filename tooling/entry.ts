import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { failure, success, timestampMs } from "@peek/contracts";
import { main, type ExitCode } from "@peek/cli";
import { coreMath } from "@peek/core-math";
import { createCaptureDriver, createClock } from "@peek/driver-cdp";
import { createFrameComparator, createSaliencyEngine } from "@peek/engine-saliency";
import { createArbiter, createLocalArbiter, defaultArbiterTemperature } from "@peek/arbiter-jev";
import { serveReview, writeBundle } from "../verification/golden-eval/review-app.ts";
import { verifyInstalled } from "../verification/fixtures-server/installed.ts";
import { recordCapture, replayCapture } from "./capture-cassette.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const version: string = JSON.parse(readFileSync(resolve(root,"package.json"),"utf8")).version;
const artifact = (category: string) => resolve("artifacts", category,
  `${new Date().toISOString().replace(/[:.]/gu, "-")}-${process.pid}`);

function run(bin: string, args: string[], cwd: string): Promise<ExitCode> {
  return new Promise(resolve => {
    const child = spawn(bin, args, { cwd, stdio: "inherit" });
    child.once("error", error => { process.stderr.write(`${error.message}\n`); resolve(1); });
    child.once("close", code => resolve(code === 0 ? 0 : 1));
  });
}

process.exitCode = await main(process.argv.slice(2), {
  version,
  directory: () => artifact("audit"),
  stdout: value => { process.stdout.write(value); },
  stderr: value => { process.stderr.write(value); },
  ports(options) {
    if (options.mode === "live" && !process.env.JEV_API_KEY && existsSync(".env")) process.loadEnvFile();
    const mockEndpoint = process.env.PEEK_JEV_MOCK_ENDPOINT ? new URL(process.env.PEEK_JEV_MOCK_ENDPOINT) : undefined;
    if (mockEndpoint && (mockEndpoint.protocol !== "http:" || mockEndpoint.hostname !== "127.0.0.1"
      || mockEndpoint.username || mockEndpoint.password)) throw Error("Fixture Jev endpoint must be HTTP on 127.0.0.1.");
    const apiKey = mockEndpoint ? "fixture-no-secret" : process.env.JEV_API_KEY;
    const cachedSum = resolve(root, ".cache/peek-models/sum-ui.onnx");
    const sum = process.env.PEEK_SUM_ONNX ?? (existsSync(cachedSum) ? cachedSum : undefined);
    const temperature = Number(process.env.PEEK_JEV_TEMPERATURE ?? defaultArbiterTemperature);
    if (!Number.isFinite(temperature) || temperature <= 0) throw Error("PEEK_JEV_TEMPERATURE must be a positive number.");
    const jevTimeoutMs = Number(process.env.PEEK_JEV_TIMEOUT_MS ?? 6000);
    if (!Number.isFinite(jevTimeoutMs) || jevTimeoutMs < 100 || jevTimeoutMs > 30000) {
      throw Error("PEEK_JEV_TIMEOUT_MS must be between 100 and 30000.");
    }
    const clock = createClock();
    const directory = options.cassettes ?? process.env.PEEK_CASSETTE_DIR
      ?? (options.recapture ? resolve(root, "verification/cassettes") : resolve("artifacts/cassettes"));
    const captureDriver = () => createCaptureDriver(clock, options.filterTailNoise ? createFrameComparator() : undefined);
    const capture = options.mode === "replay" && !options.recapture ? replayCapture(directory, options.filterTailNoise)
      : options.record ? recordCapture(directory, captureDriver(), options.filterTailNoise)
        : captureDriver();
    return {
      clock,
      capture,
      saliency: createSaliencyEngine({
        kind: options.saliency,
        path: options.model ?? (options.saliency === "sum" ? sum : process.env.PEEK_UMSI_ONNX),
        attentionDecay: options.attentionDecay,
      }),
      arbiter: options.mode === "offline" ? createLocalArbiter() : createArbiter({
        directory, record: options.record, temperature,
        timeoutMs: timestampMs(mockEndpoint ? 180 : jevTimeoutMs),
        ...(apiKey ? { apiKey } : {}),
        ...(mockEndpoint ? { endpoint: mockEndpoint.href } : {}),
      }),
      math: coreMath,
    };
  },
  async open(path) {
    const executable = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
    const code = await run(executable, [resolve(path, "report.html")], process.cwd());
    return code === 0 ? success(true) : failure("REPORT_WRITE_FAILED", `Could not open ${resolve(path, "report.html")}.`);
  },
  async review(options) {
    const sourceCorpus = resolve(root, "verification/golden-eval");
    const assets = existsSync(resolve(sourceCorpus, "dataset.jsonl")) ? sourceCorpus : resolve(root, "dist/review-corpus");
    const folder = options.corpus ? resolve(options.corpus) : assets;
    const client = resolve(root, "dist/review-client.js");
    const executable=process.platform==="darwin"?"open":process.platform==="win32"?"explorer.exe":"xdg-open";
    if(options.bundle){
      const file=await writeBundle(folder,client,options.out??"review.html",assets,options.annotations);
      process.stdout.write(file+"\n");
      return options.open ? run(executable,[file],process.cwd()) : 0;
    }
    const {server,url}=await serveReview(folder,client,options.port,assets,options.annotations);
    process.stdout.write(url+"\n");
    if(options.open)await run(executable,[url],process.cwd());
    const close=()=>server.close();
    process.once("SIGINT",close);process.once("SIGTERM",close);
    await new Promise<void>(done=>server.once("close",done));
    process.off("SIGINT",close);process.off("SIGTERM",close);return 0;
  },
  async verify(suite, directory) {
    const destination = directory ? resolve(directory) : artifact("verify");
    const verifyScript = resolve(root, "tooling/verify.mjs");
    if (existsSync(verifyScript)) return run(process.execPath, [verifyScript, suite, destination], root);
    const result = await verifyInstalled(destination, suite, resolve(root, "peek.mjs"));
    process.stdout.write(`${result ? "PASS" : "FAIL"} ${resolve(destination, "verification-manifest.json")}\n`);
    return result ? 0 : 1;
  },
});
