import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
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

export function resolveSumModelPath(root: string): string | undefined {
  const path = process.env.PIVOI_SUM_ONNX || resolve(root, ".cache/pivoi-models/sum-ui.onnx");
  return statSync(path, { throwIfNoEntry: false })?.isFile() ? path : undefined;
}

export async function probeSaliency(modelPath: string | undefined) {
  if (modelPath) {
    try {
      const { InferenceSession } = await import("onnxruntime-node");
      if (typeof InferenceSession?.create === "function") return { kind: "sum", detail: "sum (onnx)" } as const;
    } catch (error) {
      return { kind: "heuristic", detail: `heuristic (ONNX unavailable: ${errorMessage(error).split("\n")[0]?.slice(0, 42)})` } as const;
    }
  }
  return { kind: "heuristic", detail: "heuristic (built-in)" } as const;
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

export async function runEnvironmentCheck(root: string, setup: boolean): Promise<CheckReport> {
  const inspect = async (): Promise<CheckReport> => {
    const runtime = runtimeCheck();
    const [sharpItem, browser, saliencyItem] = await Promise.all([
      sharpCheck(),
      chromiumCheck(),
      probeSaliency(resolveSumModelPath(root)),
    ]);
    const items: CheckItem[] = [
      runtime,
      sharpItem,
      browser.playwrightItem,
      browser.browserItem,
      { label: "saliency", detail: saliencyItem.detail, status: "ok", required: false },
      jevKeyCheck(),
    ];
    const missing = items.find((item) => item.required && item.status === "missing");
    return { items, ready: !missing, ...(missing?.hint ? { setupHint: missing.hint } : {}) };
  };

  const initial = await inspect();
  if (!setup || initial.ready) return initial;
  const needsChromium = initial.items.some((item) => item.label === "chromium" && item.status === "missing");
  if (needsChromium && initial.items.some((item) => item.label === "playwright-core" && item.status === "ok")) {
    await installChromium();
    return await inspect();
  }
  return initial;
}
