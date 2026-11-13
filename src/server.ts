import { homedir } from "node:os";
import { resolve } from "node:path";
import homepage from "../web/index.html";
import { createApi } from "./api";
import { AuditStore } from "./store";
import { capturePage } from "./capture";
import { analyzeCapture } from "./analyzer";
import { acquireOwnership } from "./ownership";

const store = new AuditStore(resolve(process.env.DATA_DIR ?? `${homedir()}/Downloads/lighthouse-vai/audits`));
const ownership = await acquireOwnership(store.directory);
try {
  await store.init();
  const api = createApi(store, { capture: capturePage, analyze: analyzeCapture });
  const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 3000),
  idleTimeout: 30,
  development: process.env.NODE_ENV !== "production",
  routes: { "/": homepage },
  fetch: api,
  });
  const shutdown = async () => { await server.stop(true); await ownership.release(); process.exit(0); };
  process.once("SIGINT", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });
  console.log(`Visual Attention Insights: ${server.url}`);
  console.log(`Reports: ${store.directory}`);
} catch (error) { await ownership.release(); throw error; }
