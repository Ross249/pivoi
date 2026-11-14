import type { AuditConfig } from "./types";
import { parseWebsiteTarget } from "./security";

export function defaultConfig(): AuditConfig {
  return { url: "", device: "desktop", durationMs: 5000, intervalMs: 500, topN: 3,
    analyzer: process.env.JEV_API_KEY ? "jev" : "heuristic", ready: { type: "timeout" }, network: "public" };
}

export function parseConfig(input: unknown): AuditConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected a JSON settings object.");
  const value = { ...defaultConfig(), ...input } as AuditConfig;
  if (typeof value.url !== "string" || value.url.length > 2048) throw new Error("A website URL is required (maximum 2048 characters).");
  if (!["public", "local"].includes(value.network ?? "public")) throw new Error("Network mode must be public or local.");
  const target = parseWebsiteTarget(value.url, { network: value.network });
  value.url = target.url.href;
  if (!["desktop", "mobile"].includes(value.device)) throw new Error("Device must be desktop or mobile.");
  if (!["jev", "heuristic"].includes(value.analyzer)) throw new Error("Analyzer must be jev or heuristic.");
  if (value.analyzer === "jev" && !process.env.JEV_API_KEY) throw new Error("Set JEV_API_KEY in .env to use Jev, or select heuristic preview.");
  if (!Number.isInteger(value.durationMs) || value.durationMs < 1000 || value.durationMs > 240000) throw new Error("Observation duration must be between 1 second and 4 minutes.");
  if (![100, 250, 500, 1000].includes(value.intervalMs)) throw new Error("Sampling interval must be 100, 250, 500 or 1000 ms.");
  if (!Number.isInteger(value.topN) || value.topN < 1 || value.topN > 10) throw new Error("Top N must be between 1 and 10.");
  if (!value.ready || typeof value.ready !== "object") throw new Error("Choose a valid ready condition.");
  switch (value.ready.type) {
    case "timeout": value.ready = { type: "timeout" }; break;
    case "selector":
      if (typeof value.ready.selector !== "string" || !value.ready.selector.trim() || value.ready.selector.length > 300) throw new Error("Enter a ready selector (maximum 300 characters).");
      value.ready = { type: "selector", selector: value.ready.selector.trim() }; break;
    case "window-flag":
      if (typeof value.ready.name !== "string" || !/^[a-zA-Z_$][\w$]{0,99}$/.test(value.ready.name)) throw new Error("Enter a window property name, such as appReady.");
      value.ready = { type: "window-flag", name: value.ready.name }; break;
    default: throw new Error("Unsupported ready condition.");
  }
  // Construct only validated fields; never persist untrusted extra properties.
  return { url: value.url, device: value.device, analyzer: value.analyzer, durationMs: value.durationMs,
    intervalMs: value.intervalMs, topN: value.topN, ready: value.ready, network: value.network ?? "public",
    ...(target.httpFallbackUrl ? { httpFallbackUrl: target.httpFallbackUrl } : {}) };
}
