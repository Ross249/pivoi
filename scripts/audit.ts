import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { capturePage } from "../src/capture";
import { analyzeCapture } from "../src/analyzer";
import { createLiveAnalyzer } from "../src/live-analyzer";
import { runAudit } from "../src/audit-runner";
import { parseConfig } from "../src/config";
import { AuditStore } from "../src/store";
import { acquireOwnership } from "../src/ownership";
import type { Audit, AuditPair } from "../src/types";

const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: true, options: {
  analyzer: { type: "string" }, duration: { type: "string", default: "5000" },
  interval: { type: "string", default: "500" }, "top-n": { type: "string", default: "3" },
  selector: { type: "string" }, "window-flag": { type: "string" },
  "proxy-dns": { type: "boolean" }, help: { type: "boolean" },
} });
if (values.help || positionals.length !== 1) {
  console.log("Usage: bun run audit <website> [--analyzer jev|heuristic] [--duration 5000] [--interval 500] [--top-n 3] [--selector '#ready' | --window-flag appReady] [--proxy-dns]\nCreates fresh Desktop and Mobile reports for a public website. Maximum duration: 240000 ms (4 minutes).");
  process.exit(values.help ? 0 : 1);
}
if (values["proxy-dns"]) process.env.VAI_TRUST_FAKE_IP_DNS = "1";
let ownership: Awaited<ReturnType<typeof acquireOwnership>> | undefined;
const store = new AuditStore(resolve(process.env.DATA_DIR ?? `${homedir()}/Downloads/lighthouse-vai/audits`));
function errorMessage(error: unknown): string {
  let message = error instanceof Error ? error.message : "Audit failed";
  if (process.env.JEV_API_KEY) message = message.split(process.env.JEV_API_KEY).join("[redacted]");
  return message;
}
async function run(audit: Audit): Promise<void> {
  let previous = "";
  await runAudit(audit, store, {
    capture: (config, directory, progress, onFrame) => capturePage(config, directory, progress, { onFrame }),
    analyze: analyzeCapture,
    beginLive: createLiveAnalyzer,
  }, current => {
    if (current.progress !== previous) console.log(`${current.config.device}: ${current.progress}`);
    previous = current.progress;
  });
  if (audit.error) console.error(`${audit.config.device}: ${audit.error}`);
}
try {
  if (values.selector !== undefined && values["window-flag"] !== undefined) throw new Error("Choose one ready condition.");
  const config = parseConfig({ url: positionals[0], device: "desktop", network: "public",
    ...(values.analyzer ? { analyzer: values.analyzer } : {}), durationMs: Number(values.duration),
    intervalMs: Number(values.interval), topN: Number(values["top-n"]),
    ready: values.selector !== undefined ? { type: "selector", selector: values.selector } : values["window-flag"] !== undefined ? { type: "window-flag", name: values["window-flag"] } : { type: "timeout" },
  });
  ownership = await acquireOwnership(store.directory);
  const id = crypto.randomUUID(), createdAt = new Date().toISOString();
  const desktopId = crypto.randomUUID(), mobileId = crypto.randomUUID();
  const create = (device: "desktop" | "mobile", auditId: string, siblingId: string): Audit => ({
    id: auditId, pairId: id, pairedAuditId: siblingId, createdAt, config: { ...config, device },
    status: "queued", progress: "Waiting for browser…", annotations: [],
  });
  const pair: AuditPair = { id, createdAt, audits: {
    desktop: create("desktop", desktopId, mobileId), mobile: create("mobile", mobileId, desktopId),
  } };
  await store.savePair(pair);
  await Promise.all(Object.values(pair.audits).map(run));
  console.log(JSON.stringify({ id: pair.id, report: `/?pair=${pair.id}`, audits: Object.fromEntries(Object.entries(pair.audits).map(([device, audit]) => [device, {
    id: audit.id, status: audit.status, file: `${store.path(audit.id)}/audit.json`,
    frames: audit.capture?.frames.length, analyzedFrames: audit.report?.analyzedFrames, model: audit.report?.model,
    ...(audit.error ? { error: audit.error } : {}),
  }])) }, null, 2));
  if (Object.values(pair.audits).some(audit => audit.status === "failed")) process.exitCode = 1;
} catch (error) { console.error(errorMessage(error)); process.exitCode = 1; }
finally { await ownership?.release(); }
