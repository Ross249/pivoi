import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { capturePage, parseCaptureEvent, type CaptureOptions } from "../src/capture";
import type { AuditConfig } from "../src/types";

let directory: string;
beforeAll(async () => {
  const base = join(homedir(), "Downloads/lighthouse-vai/smoke");
  await mkdir(base, { recursive: true });
  directory = await mkdtemp(join(base, "capture-test-"));
});
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

const config: AuditConfig = {
  url: "https://93.184.216.34/fixture", device: "desktop", durationMs: 1600,
  intervalMs: 250, topN: 3, analyzer: "heuristic", ready: { type: "timeout" },
};
const fixture = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
<style>body {margin:0;font:24px sans-serif}h1{margin:0;padding:30px;background:#f5a22b}button{margin:20px;padding:20px}#spacer{height:0}</style>
<h1 id="headline">Stable heading</h1><div id="spacer"></div><button id="action" disabled>Continue</button>
<script>setTimeout(() => {document.querySelector('#spacer').style.height='120px';document.querySelector('h1').style.background='#1166cc'},400);
setTimeout(() => {document.querySelector('#action').disabled=false;window.appReady=true},800);</script>`;
const routeFixture = (html = fixture): CaptureOptions => ({
  setupContext: async context => {
    await context.route("https://93.184.216.34/**", route => route.fulfill({ contentType: "text/html", body: html }));
  },
});

describe("fresh browser capture", () => {
  test("validates untrusted exposed-binding events", () => {
    expect(parseCaptureEvent({ type: "ready", epochMs: 1100 }, 1000, 1200)).toBeUndefined();
    expect(parseCaptureEvent({ type: "fcp", epochMs: Infinity }, 1000, 1200)).toBeUndefined();
    expect(parseCaptureEvent({ type: "fcp", epochMs: 900 }, 1000, 1200)).toBeUndefined();
    expect(parseCaptureEvent({ type: "fcp", epochMs: 5000 }, 1000, 1200)).toBeUndefined();
    expect(parseCaptureEvent({ type: "layout-shift", epochMs: 1100, value: -1, hadRecentInput: false }, 1000, 1200)).toBeUndefined();
    expect(parseCaptureEvent({ type: "layout-shift", epochMs: 1100, value: 0.2, hadRecentInput: false, regionIds: ["dom-123-1", 5, "bad"] }, 1000, 1200)).toEqual({ type: "layout-shift", timestampMs: 100, value: 0.2, hadRecentInput: false, regionIds: ["dom-123-1"] });
    expect(parseCaptureEvent({ type: "mutation", epochMs: 1100, detail: "x".repeat(1000) }, 1000, 1200)?.detail?.length).toBe(160);
  });
  test("records actual frames, stable regions, layout shifts, and a bounded observation timeline", async () => {
    const path = join(directory, "timeline");
    const result = await capturePage(config, path, undefined, routeFixture());
    expect(result.frames.length).toBeGreaterThanOrEqual(5);
    expect(result.frames[0].timestampMs).toBe(0);
    expect(result.frames[0].regions).toEqual([]);
    expect(result.readyReached).toBe(false);
    expect(result.durationMs).toBeGreaterThanOrEqual(config.durationMs);
    expect(result.durationMs).toBeLessThan(config.durationMs + 3000);
    const headings = result.frames.flatMap(frame => frame.regions.filter(region => region.selector === "#headline"));
    expect(headings.length).toBeGreaterThan(1);
    expect(new Set(headings.map(region => region.id)).size).toBe(1);
    expect(result.events.some(event => event.type === "fcp")).toBe(true);
    expect(result.events.some(event => event.type === "layout-shift" && (event.value ?? 0) > 0)).toBe(true);
    expect(result.events.some(event => event.type === "mutation")).toBe(true);
    expect(result.events.some(event => event.type === "ready")).toBe(false);
    expect(result.events.at(-1)?.type).toBe("timeout");
    expect(result.frames.flatMap(frame => frame.eventIds).sort()).toEqual(result.events.map(event => event.id).sort());
    expect(result.frames.every((frame, index) => index === 0 || frame.timestampMs > result.frames[index - 1].timestampMs)).toBe(true);
    const last = result.frames.at(-1)!;
    const dimensions = await sharp(join(path, last.screenshot)).metadata();
    expect(dimensions.width).toBe(result.viewport.width);
    expect(dimensions.height).toBe(result.viewport.height);
    expect(await Bun.file(join(path, result.frames[0].screenshot)).arrayBuffer()).not.toEqual(await Bun.file(join(path, last.screenshot)).arrayBuffer());
  }, 15_000);

  test("explicit readiness waits for an enabled selector and stops before the deadline", async () => {
    const result = await capturePage({ ...config, durationMs: 5000, ready: { type: "selector", selector: "#action" } }, join(directory, "ready"), undefined, routeFixture());
    expect(result.readyReached).toBe(true);
    expect(result.durationMs).toBeGreaterThanOrEqual(800);
    expect(result.durationMs).toBeLessThan(3000);
    expect(result.events.filter(event => event.type === "ready")).toHaveLength(1);
    expect(result.events.some(event => event.type === "timeout")).toBe(false);
  }, 15_000);

  test("mobile screenshots and boxes share coordinates even without a viewport meta tag", async () => {
    const html = `<h1 id="wide" style="margin:0;width:900px;height:100px;background:red">Mobile fixture</h1><script>window.appReady=true</script>`;
    const result = await capturePage({ ...config, device: "mobile", ready: { type: "window-flag", name: "appReady" } }, join(directory, "mobile"), undefined, routeFixture(html));
    expect(result.readyReached).toBe(true);
    expect(result.viewport.width).toBe(412);
    const region = result.frames.at(-1)!.regions.find(item => item.selector === "#wide")!;
    expect(region.bbox.width).toBeLessThanOrEqual(result.viewport.width);
    expect(region.bbox.width).toBeGreaterThan(300);
    const dimensions = await sharp(join(directory, "mobile", result.frames.at(-1)!.screenshot)).metadata();
    expect(dimensions.width).toBe(result.viewport.width);
  }, 15_000);

  test("unreached readiness is reported and private subresource traffic is blocked", async () => {
    const html = `<h1>Public fixture</h1><img src="http://127.0.0.1:12345/private"><script>fetch('http://169.254.169.254/latest/meta-data').catch(()=>{})</script>`;
    const result = await capturePage({ ...config, durationMs: 1000, ready: { type: "window-flag", name: "neverReady" } }, join(directory, "blocked"), undefined, routeFixture(html));
    expect(result.readyReached).toBe(false);
    expect(result.warnings.some(warning => warning.includes("blocked"))).toBe(true);
    expect(result.warnings.some(warning => warning.includes("not reached"))).toBe(true);
  }, 15_000);

  test("rejects private navigation before opening a browser", async () => {
    await expect(capturePage({ ...config, url: "http://127.0.0.1" }, join(directory, "private"))).rejects.toThrow();
  });

  test("blocks a private redirect before any connection reaches the local listener", async () => {
    let privateHits = 0;
    const privateServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      privateHits++;
      return new Response("<h1>Private network</h1>", { headers: { "Content-Type": "text/html" } });
    } });
    try {
      const result = await capturePage({ ...config, url: "http://93.184.216.34/redirect", durationMs: 1000 }, join(directory, "redirect"), undefined, {
        setupContext: async context => {
          await context.route("http://93.184.216.34/**", route => route.fulfill({ status: 302, headers: { location: privateServer.url.href } }));
        },
      });
      expect(privateHits).toBe(0);
      expect(result.warnings.some(warning => warning.includes("redirect") && warning.includes("blocked"))).toBe(true);
    } finally { privateServer.stop(true); }
  }, 15_000);

  test("local sites on arbitrary ports follow redirects and use distinct mobile/desktop browser profiles", async () => {
    const userAgents: string[] = [];
    const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/redirect") return Response.redirect(new URL("/app#/dashboard", url), 302);
      userAgents.push(request.headers.get("user-agent") ?? "");
      return new Response(`<meta name="viewport" content="width=device-width,initial-scale=1"><title>Development dashboard</title><h1 id="profile"></h1><script>document.querySelector('h1').textContent=innerWidth+':'+navigator.maxTouchPoints;window.appReady=true</script>`, { headers: { "content-type": "text/html" } });
    } });
    try {
      const results = [];
      for (const device of ["desktop", "mobile"] as const) results.push(await capturePage({ ...config, device, url: new URL("/redirect", site.url).href, network: "local", ready: { type: "window-flag", name: "appReady" } }, join(directory, `local-${device}`)));
      expect(results.map(result => result.viewport.width)).toEqual([1440, 412]);
      expect(results.map(result => result.deviceProfile?.hasTouch)).toEqual([false, true]);
      expect(results.every(result => result.deviceProfile?.deviceScaleFactor === 1)).toBe(true);
      expect(results.every(result => result.finalUrl.endsWith("/app#/dashboard"))).toBe(true);
      expect(results.every(result => result.httpStatus === 200 && result.pageTitle === "Development dashboard" && result.pageAccess === "ok")).toBe(true);
      expect(userAgents.some(agent => agent.includes("Mobile"))).toBe(true);
      expect(userAgents.some(agent => agent.includes("Windows") && !agent.includes("Mobile"))).toBe(true);
      await expect(capturePage({ ...config, url: site.url.href, network: "local" }, join(directory, "self-server"), undefined, { blockedLoopbackPorts: [site.port!] })).rejects.toThrow("audit server");
    } finally { site.stop(true); }
  }, 15_000);

  test("reports HTTP errors and recognizable browser challenges instead of claiming normal content", async () => {
    const result = await capturePage(config, join(directory, "challenge"), undefined, { setupContext: async context => {
      await context.route("https://93.184.216.34/**", route => route.fulfill({ status: 403, contentType: "text/html", body: "<title>Just a moment...</title><h1>Verify you are human</h1>" }));
    } });
    expect(result.httpStatus).toBe(403);
    expect(result.pageAccess).toBe("challenge");
    expect(result.warnings.some(warning => warning.includes("verification challenge"))).toBe(true);
  }, 15_000);
});
