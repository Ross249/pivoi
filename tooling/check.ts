import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, createReadStream, createWriteStream, statSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "@pivoi/contracts";
import type { CheckItem, CheckReport } from "@pivoi/cli";

function runtimeCheck(): CheckItem {
  if (process.versions.bun) {
    return { label: "runtime", detail: `bun ${process.versions.bun}`, status: "ok", required: true };
  }
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const supported = major > 20 || (major === 20 && minor >= 12);
  return {
    label: "runtime",
    detail: `node v${process.versions.node}`,
    status: supported ? "ok" : "missing",
    required: true,
    ...(supported ? {} : { hint: "Upgrade to Node.js >= 20.12.0." }),
  };
}

async function sharpCheck(): Promise<CheckItem> {
  try {
    const mod = await import("sharp");
    const version = mod.default.versions.sharp;
    return { label: "sharp", detail: `v${version}`, status: "ok", required: true };
  } catch (error) {
    return {
      label: "sharp",
      detail: errorMessage(error).slice(0, 40),
      status: "missing",
      required: true,
      hint: "npm install --include=optional sharp",
    };
  }
}

async function chromiumCheck(): Promise<{ playwrightItem: CheckItem; browserItem: CheckItem }> {
  try {
    const { chromium } = await import("playwright-core");
    const executable = chromium.executablePath();
    const playwrightItem: CheckItem = { label: "playwright-core", detail: "loaded", status: "ok", required: true };
    try {
      accessSync(executable, constants.X_OK);
      return { playwrightItem, browserItem: { label: "chromium", detail: "installed", status: "ok", required: true } };
    } catch {
      return { playwrightItem, browserItem: {
        label: "chromium", detail: "not installed or not executable", status: "missing", required: true,
        hint: "npx @jimluo/pivoi check --setup",
      } };
    }
  } catch (error) {
    return {
      playwrightItem: {
        label: "playwright-core",
        detail: errorMessage(error).slice(0, 32),
        status: "missing",
        required: true,
        hint: "npm install playwright-core",
      },
      browserItem: {
        label: "chromium",
        detail: "unavailable",
        status: "missing",
        required: true,
      },
    };
  }
}

const sumRelease = {
  version: "03b6eb88-fp32",
  url: "https://github.com/Ross249/pivoi/releases/download/models-sum-ui-03b6eb88-fp32/sum-ui-03b6eb88-fp32.onnx.gz",
  archive: { bytes: 213226592, sha256: "0aecdbc346341797fd94ee0d57c03636154459edfa56168c6ef6355d3b25238d" },
  model: { bytes: 231293436, sha256: "32ffa20015076d0dcaf41da271721cc4f72aa12dd32bca872d50a6ce9a808447" },
};

export function userModelPath(env: NodeJS.ProcessEnv = process.env): string {
  const cache = process.platform === "win32"
    ? env.LOCALAPPDATA || resolve(homedir(), "AppData/Local")
    : env.XDG_CACHE_HOME || resolve(homedir(), ".cache");
  return resolve(cache, "pivoi/models", `sum-ui-${sumRelease.version}.onnx`);
}

export function resolveSumModel(root: string, explicit?: string, env: NodeJS.ProcessEnv = process.env) {
  if (explicit) {
    if (!statSync(explicit, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`--model must point to a local ONNX file: ${explicit}`);
    }
    return { path: resolve(explicit), source: "--model" };
  }
  if (env.PIVOI_SUM_ONNX) {
    return statSync(env.PIVOI_SUM_ONNX, { throwIfNoEntry: false })?.isFile()
      ? { path: resolve(env.PIVOI_SUM_ONNX), source: "PIVOI_SUM_ONNX" } : undefined;
  }
  const path = [resolve(root, ".cache/pivoi-models/sum-ui.onnx"), userModelPath(env)].find(candidate =>
    statSync(candidate, { throwIfNoEntry: false })?.isFile());
  return path ? { path, source: "cached" } : undefined;
}

function verifyBytes(expected: typeof sumRelease.model, label: string): Transform {
  const hash = createHash("sha256");
  let received = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.byteLength;
      if (received > expected.bytes) return done(new Error(`SUM ${label} exceeds ${expected.bytes} bytes.`));
      hash.update(chunk);
      done(null, chunk);
    },
    flush(done) {
      if (received !== expected.bytes) return done(new Error(`SUM ${label} received ${received} of ${expected.bytes} bytes.`));
      if (hash.digest("hex") !== expected.sha256) return done(new Error(`SUM ${label} SHA-256 mismatch.`));
      done();
    },
  });
}

export async function downloadSumModel(path: string, pin: Omit<typeof sumRelease, "version"> = sumRelease): Promise<void> {
  const cached = statSync(path, { throwIfNoEntry: false });
  if (cached?.isFile() && cached.size === pin.model.bytes) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    if (hash.digest("hex") === pin.model.sha256) return;
  }
  await mkdir(dirname(path), { recursive: true });
  const partial = `${path}.${randomUUID()}.part`;
  const { Agent, EnvHttpProxyAgent, request } = await import("undici/index.js");
  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY;
  const dispatcher = proxy ? new EnvHttpProxyAgent() : new Agent();
  const signal = AbortSignal.timeout(45 * 60_000);
  try {
    const { statusCode, body } = await request(pin.url, {
      dispatcher, signal, maxRedirections: 5, headersTimeout: 60_000, bodyTimeout: 60_000,
      headers: { "accept-encoding": "identity" },
    });
    if (statusCode !== 200) {
      await body.dump({ limit: 65536 });
      throw new Error(`Model host returned HTTP ${statusCode}.`);
    }
    await pipeline(
      body, verifyBytes(pin.archive, "archive"), createGunzip(), verifyBytes(pin.model, "graph"),
      createWriteStream(partial, { flags: "wx", mode: 0o600 }), { signal },
    );
    await rename(partial, path);
  } catch (error) {
    throw new Error(`SUM setup failed: ${errorMessage(error)} Check the network, HTTPS_PROXY / NO_PROXY, and available cache space, then retry.`);
  } finally {
    await dispatcher.destroy();
    await rm(partial, { force: true });
  }
}

async function onnxRuntimeCheck(): Promise<CheckItem> {
  try {
    const { InferenceSession } = await import("onnxruntime-node");
    if (typeof InferenceSession?.create !== "function") throw new Error("InferenceSession.create unavailable");
    return { label: "onnxruntime-node", detail: "available", status: "ok", required: false };
  } catch (error) {
    return {
      label: "onnxruntime-node", detail: errorMessage(error).split("\n")[0]?.slice(0, 80) || "unavailable",
      status: "optional", required: false, hint: "Install onnxruntime-node on a supported platform to enable neural SUM.",
    };
  }
}

function jevKeyCheck(): CheckItem {
  const present = Boolean(process.env.JEV_API_KEY?.trim());
  return {
    label: "JEV_API_KEY",
    detail: present ? "exported" : "not set",
    status: present ? "ok" : "optional",
    required: false,
    ...(present ? {} : { hint: 'Only needed for --jev-mode=ON: export JEV_API_KEY="your-key"' }),
  };
}

async function installChromium(): Promise<void> {
  const directory = dirname(fileURLToPath(import.meta.resolve("playwright-core/package.json")));
  const cli = resolve(directory, "cli.js");
  process.stderr.write("Installing Chromium via playwright-core...\n");
  const exitCode = await new Promise<number>((resolveCode, reject) => {
    const child = spawn(process.execPath, [cli, "install", "chromium"], { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code) => resolveCode(code ?? 1));
  });
  if (exitCode !== 0) {
    throw new Error(`playwright-core install chromium exited with status ${exitCode}.`);
  }
}

export async function runEnvironmentCheck(root: string, setup: boolean, withModel: boolean): Promise<CheckReport> {
  const [sharpItem, chromium, onnx] = await Promise.all([sharpCheck(), chromiumCheck(), onnxRuntimeCheck()]);
  let browser = chromium.browserItem;
  if (setup && browser.status === "missing" && chromium.playwrightItem.status === "ok") {
    await installChromium();
    browser = (await chromiumCheck()).browserItem;
  }
  if (withModel && onnx.status === "ok") {
    const path = userModelPath();
    process.stderr.write(`Checking opt-in SUM ${sumRelease.version} in ${path} (213 MB download if absent).\n`);
    await downloadSumModel(path);
  }
  const model = resolveSumModel(root);
  const available = model && onnx.status === "ok";
  const hint = process.env.PIVOI_SUM_ONNX && !model
    ? `Check PIVOI_SUM_ONNX: ${process.env.PIVOI_SUM_ONNX}`
    : "Run: pivoi check --setup --with-model to enable neural SUM saliency (213 MB).";
  const items: CheckItem[] = [
    runtimeCheck(), sharpItem, chromium.playwrightItem, browser,
    withModel && onnx.status !== "ok" ? { ...onnx, status: "missing", required: true } : onnx,
    available
      ? { label: "saliency", detail: `sum (onnx · ${model.source})`, status: "ok", required: false, hint: model.path }
      : { label: "saliency", detail: "heuristic (built-in)", status: "ok", required: false,
          ...(onnx.status === "ok" ? { hint } : {}) },
    jevKeyCheck(),
  ];
  const missing = items.find(item => item.required && item.status === "missing");
  return { items, ready: !missing, ...(missing?.hint ? { setupHint: missing.hint } : {}) };
}
