import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import sharp from "sharp";
import { capturePage } from "../src/capture";
import type { BrowserSnapshot } from "../src/capture-observer";
import type { SampleFrame } from "../src/types";

let directory: string;
beforeAll(async () => {
  const base = join(homedir(), "Downloads/lighthouse-vai/smoke");
  await mkdir(base, { recursive: true });
  directory = await mkdtemp(join(base, "adjacent-dom-"));
});
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

type Send = (method: string, params?: object, options?: object) => Promise<unknown>;
const html = `<style>body{margin:0;background:rgb(12,34,210)}button{position:absolute;width:200px;height:100px}#stable{left:20px;top:20px}#hud{left:200px;top:200px;background:red}#moving{left:500px;top:200px}</style><button id="stable">Stable</button><button id="hud" hidden>Health +1</button><button id="moving">Moving</button>`;
async function fixture(name: string, hooks: {
  intervalMs?: number; screenshotDelay?: number; finalScreenshot?: number; events?: boolean;
  beforeImage?: (index: number, page: Page, send: Send) => Promise<void>;
  afterImage?: (index: number, send: Send) => Promise<void>;
  snapshot?: (index: number, snapshot: BrowserSnapshot | undefined) => Promise<void>;
  onFrame?: (frame: SampleFrame) => void;
} = {}) {
  let snapshots = 0, screenshots = 0, active = 0, maxActive = 0;
  const output = join(directory, name);
  const capture = await capturePage({ url: "https://93.184.216.34/fixture", device: "desktop", analyzer: "heuristic",
    durationMs: 5000, intervalMs: hooks.intervalMs ?? 100, topN: 3, ready: { type: "window-flag", name: "appReady" } }, output, undefined, {
    setupContext: async context => {
      await context.route("https://93.184.216.34/**", route => route.fulfill({ contentType: "text/html", body: html + (hooks.events ? '<script>setInterval(()=>window.__vaiEvent({type:"mutation",epochMs:Date.now()}),150)</script>' : "") }));
      const create = context.newCDPSession.bind(context);
      context.newCDPSession = async page => {
        const session = await create(page), send = session.send.bind(session) as Send;
        session.send = (async (method: string, params?: { expression?: string }, options?: object) => {
          if (method !== "Page.captureScreenshot" && !(method === "Runtime.evaluate" && params?.expression?.includes("__vaiSnapshot"))) return send(method, params, options);
          maxActive = Math.max(maxActive, ++active);
          try {
            if (method === "Page.captureScreenshot") {
              const index = ++screenshots;
              if (index > 1) await Bun.sleep(hooks.screenshotDelay ?? 140);
              await hooks.beforeImage?.(index, "mainFrame" in page ? page : page.page(), send);
              if (index === (hooks.finalScreenshot ?? 4)) await send("Runtime.evaluate", { expression: "window.appReady=true" });
              const image = await send(method, params, options);
              await hooks.afterImage?.(index, send);
              return image;
            }
            const value = await send(method, params, options) as { result?: { value?: { snapshot?: BrowserSnapshot } } };
            snapshots++;
            await hooks.snapshot?.(snapshots, value.result?.value?.snapshot);
            return value;
          } finally { active--; }
        }) as typeof session.send;
        return session;
      };
    },
    onFrame: frame => hooks.onFrame?.(frame),
  });
  expect(capture.readyReached).toBe(true);
  expect(maxActive).toBe(1);
  expect(capture.frames[0].timestampMs).toBe(0);
  expect(capture.frames[0].domBeforeReusedFromFrameId).toBeUndefined();
  return { capture, output, snapshots };
}

describe("adjacent DOM observations", () => {
  test("shares raw post evidence before a fresh PNG, rejects later HUD/motion, and detaches consumer mutations", async () => {
    const { capture, output, snapshots } = await fixture("shared-hud", {
      afterImage: async (index, send) => {
        if (index === 3) await send("Runtime.evaluate", { expression: "document.querySelector('#hud').hidden=false;document.querySelector('#moving').style.left='600px'" });
      },
      onFrame: frame => {
        if (frame.id !== "frame-0001") return;
        frame.regions.find(region => region.selector === "#stable")!.name = "Consumer changed metadata";
        const source = frame.domSources!.find(source => source.selector === "#stable")!;
        source.name = "Consumer changed source";
        source.points[0].x = -999;
      },
    });
    expect(capture.frames).toHaveLength(4);
    expect(snapshots).toBe(4); // pre+post, then two mandatory fresh posts
    const [first, second, third] = capture.frames.slice(1);
    expect(first.domBeforeReusedFromFrameId).toBeUndefined();
    expect(second.domBeforeReusedFromFrameId).toBe(first.id);
    expect(second.domBeforeTimestampMs).toBe(first.domTimestampMs);
    expect(second.domBeforeTimestampMs).toBeLessThan(second.timestampMs);
    expect(third.domBeforeReusedFromFrameId).toBe(second.id);
    expect(second.regions.find(region => region.selector === "#stable")?.name).toBe("Stable");
    expect(second.domSources?.find(source => source.selector === "#stable")?.points.every(point => point.x >= 0)).toBe(true);
    for (const selector of ["#hud", "#moving"]) {
      expect(second.regions.some(region => region.selector === selector)).toBe(false);
      expect(second.domSources?.some(source => source.selector === selector)).toBe(false);
      expect(third.regions.some(region => region.selector === selector)).toBe(true);
    }
    expect([...await sharp(join(output, second.screenshot)).extract({ left: 210, top: 210, width: 1, height: 1 }).removeAlpha().raw().toBuffer()]).toEqual([12, 34, 210]);
    expect([...await sharp(join(output, third.screenshot)).extract({ left: 210, top: 210, width: 1, height: 1 }).removeAlpha().raw().toBuffer()]).toEqual([255, 0, 0]);
  }, 15_000);

  test("same-URL reload during a shared bracket discards DOM and requires a fresh next precheck", async () => {
    const origins: number[] = [];
    const { capture, snapshots } = await fixture("reload", {
      beforeImage: async (index, page) => { if (index === 3) await page.reload({ waitUntil: "load" }); },
      snapshot: async (_index, snapshot) => { if (snapshot?.documentTimeOrigin) origins.push(snapshot.documentTimeOrigin); },
    });
    expect(new Set(origins).size).toBe(2);
    expect(capture.frames).toHaveLength(4);
    expect(capture.frames[2].regions).toEqual([]);
    expect(capture.frames[2].domSources).toBeUndefined();
    expect(capture.frames[2].domBeforeReusedFromFrameId).toBeUndefined();
    expect(capture.frames[2].domObservation).toEqual({ status: "unavailable", reason: "document-changed" });
    expect(capture.frames[3].domBeforeReusedFromFrameId).toBeUndefined();
    expect(capture.frames[3].regions.some(region => region.selector === "#stable")).toBe(true);
    expect(snapshots).toBe(5);
  }, 15_000);

  test("an expired actual snapshot cannot be shared even when sampling already overran", async () => {
    const { capture, snapshots } = await fixture("expired", {
      finalScreenshot: 3, snapshot: async () => { await Bun.sleep(120); },
    });
    expect(capture.frames).toHaveLength(3);
    expect(snapshots).toBe(4);
    expect(capture.frames.every(frame => frame.domBeforeReusedFromFrameId === undefined)).toBe(true);
    expect(capture.frames[2].domBeforeTimestampMs!).toBeGreaterThan(capture.frames[1].domTimestampMs!);
  }, 15_000);

  test("a postcheck failure clears sharing before the next sample", async () => {
    const { capture, snapshots } = await fixture("lost-context", {
      snapshot: async index => { if (index === 3) throw new Error("Execution context was destroyed."); },
    });
    expect(capture.frames[2].regions).toEqual([]);
    expect(capture.frames[2].domObservation).toEqual({ status: "unavailable", reason: "context-lost" });
    expect(capture.frames[2].domBeforeReusedFromFrameId).toBeUndefined();
    expect(capture.frames[3].domBeforeReusedFromFrameId).toBeUndefined();
    expect(capture.frames[3].regions.some(region => region.selector === "#stable")).toBe(true);
    expect(snapshots).toBe(5);
  }, 15_000);

  test("event wakes after scheduled idle do not share a still-young endpoint", async () => {
    const { capture, snapshots } = await fixture("event-idle", { intervalMs: 500, screenshotDelay: 10, events: true });
    expect(capture.frames).toHaveLength(4);
    expect(snapshots).toBe(6);
    expect(capture.frames.every(frame => frame.domBeforeReusedFromFrameId === undefined)).toBe(true);
  }, 15_000);
});
