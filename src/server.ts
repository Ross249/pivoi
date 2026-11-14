import { homedir } from "node:os";
import { resolve } from "node:path";
import homepage from "../web/index.html";
import { createApi } from "./api";
import { AuditStore } from "./store";
import { capturePage } from "./capture";
import { analyzeCapture } from "./analyzer";
import { createLiveAnalyzer } from "./live-analyzer";
import { acquireOwnership } from "./ownership";

const store = new AuditStore(resolve(process.env.DATA_DIR ?? `${homedir()}/Downloads/lighthouse-vai/audits`));
const ownership = await acquireOwnership(store.directory);
try {
  await store.init();
  const blockedLoopbackPorts: number[] = [];
  const api = createApi(store, {
    capture: (config, directory, progress, onFrame) => capturePage(config, directory, progress, { blockedLoopbackPorts, onFrame }),
    analyze: analyzeCapture,
    beginLive: createLiveAnalyzer,
  }, { blockedLoopbackPorts });
  const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 3000),
  idleTimeout: 30,
  development: process.env.NODE_ENV !== "production",
  routes: { "/": homepage },
  fetch: api,
  });
  blockedLoopbackPorts.push(server.port!);
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Retain the PID record until process death: stopping HTTP does not cancel
    // background browser jobs. The next process safely recovers the dead owner.
    try { await server.stop(true); } finally { process.exit(0); }
  };
  process.once("SIGINT", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });
  console.log(`lighthouse: ${server.url}`);
  console.log(`Reports: ${store.directory}`);
} catch (error) { await ownership.release(); throw error; }
