import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { capturePage } from "../src/capture";
import { analyzeCapture } from "../src/analyzer";
import { parseConfig } from "../src/config";
import { AuditStore } from "../src/store";
import { acquireOwnership } from "../src/ownership";
import type { Audit } from "../src/types";

const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: true, options: {
  device: { type: "string", default: "desktop" }, analyzer: { type: "string" },
  network: { type: "string", default: "public" },
  duration: { type: "string", default: "5000" }, interval: { type: "string", default: "500" },
  "top-n": { type: "string", default: "3" }, selector: { type: "string" },
  "window-flag": { type: "string" }, "proxy-dns": { type: "boolean" }, help: { type: "boolean" },
} });
if (values.help || positionals.length !== 1) {
  console.log("Usage: bun run audit <website> [--device desktop|mobile] [--network public|local] [--analyzer jev|heuristic] [--duration 5000] [--interval 500] [--top-n 3] [--selector '#ready' | --window-flag appReady] [--proxy-dns]");
  process.exit(values.help ? 0 : 1);
}
if (values["proxy-dns"]) process.env.VAI_TRUST_FAKE_IP_DNS = "1";
let audit: Audit | undefined;
let ownership: Awaited<ReturnType<typeof acquireOwnership>> | undefined;
const store = new AuditStore(resolve(process.env.DATA_DIR ?? `${homedir()}/Downloads/lighthouse-vai/audits`));
try {
  if (values.selector !== undefined && values["window-flag"] !== undefined) throw new Error("Choose one ready condition.");
  const config = parseConfig({ url: positionals[0], device: values.device, network: values.network,
    ...(values.analyzer ? { analyzer: values.analyzer } : {}), durationMs: Number(values.duration),
    intervalMs: Number(values.interval), topN: Number(values["top-n"]),
    ready: values.selector !== undefined ? { type: "selector", selector: values.selector } : values["window-flag"] !== undefined ? { type: "window-flag", name: values["window-flag"] } : { type: "timeout" },
  });
  ownership = await acquireOwnership(store.directory);
  // Do not initialize the whole store: the CLI must not mark a server job interrupted.
  audit = { id: crypto.randomUUID(), config, createdAt: new Date().toISOString(), status: "recording", progress: "Recording", annotations: [] };
  await store.save(audit);
  const directory = store.path(audit.id);
  audit.capture = await capturePage(config, directory, console.log);
  audit.status = "analyzing";
  await store.save(audit);
  audit.report = await analyzeCapture(audit.capture, config, directory, console.log);
  audit.status = "complete";
  audit.progress = "Analysis complete";
  await store.save(audit);
  console.log(JSON.stringify({ id: audit.id, report: `${directory}/audit.json`, frames: audit.capture.frames.length, analyzedFrames: audit.report.analyzedFrames, model: audit.report.model, cls: audit.report.cls }, null, 2));
} catch (error) {
  let message = error instanceof Error ? error.message : "Audit failed";
  if (process.env.JEV_API_KEY) message = message.split(process.env.JEV_API_KEY).join("[redacted]");
  if (audit) {
    audit.status = "failed"; audit.error = message; audit.progress = "Analysis failed";
    try { await store.save(audit); } catch { console.error("Could not persist the failed audit; check report directory access."); }
  }
  console.error(message);
  process.exitCode = 1;
} finally { await ownership?.release(); }
