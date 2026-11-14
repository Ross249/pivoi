import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readJevRequest } from "./jev-request-helper";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { capturePage, parseCaptureEvent, type CaptureOptions } from "../src/capture";
import { parseConfig } from "../src/config";
import { scoreWithJev } from "../src/jev";
import type { AuditConfig, CaptureResult, Region, SampleFrame } from "../src/types";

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
    expect(parseCaptureEvent({ type: "mutation", epochMs: 1100, regionIds: ["dom-123-1", "unsafe", 42] }, 1000, 1200)?.regionIds).toEqual(["dom-123-1"]);
    expect(parseCaptureEvent({ type: "mutation", epochMs: 1100, regionIds: Array.from({ length: 30 }, (_, i) => `dom-123-${i}`) }, 1000, 1200)?.regionIds).toHaveLength(20);
  });
  test("records actual frames, stable regions, layout shifts, and a bounded observation timeline", async () => {
    const path = join(directory, "timeline");
    const result = await capturePage(config, path, undefined, routeFixture());
    expect(result.frames.length).toBeGreaterThanOrEqual(5);
    expect(result.frames[0].timestampMs).toBe(0);
    expect(result.frames[0].regions).toEqual([]);
    expect(result.frames[0].domObservation).toBeUndefined();
    expect(result.readyReached).toBe(false);
    expect(result.durationMs).toBeGreaterThanOrEqual(config.durationMs);
    expect(result.durationMs).toBeLessThan(config.durationMs + 3000);
    const headings = result.frames.flatMap(frame => frame.regions.filter(region => region.selector === "#headline"));
    expect(headings.length).toBeGreaterThan(1);
    const headingSamples = result.frames.map(frame => frame.regions.filter(region => region.selector === "#headline").map(region => region.id)).filter(ids => ids.length);
    expect(headingSamples.every(ids => ids.join() === headingSamples[0].join())).toBe(true);
    expect(new Set(headings.filter(region => region.id === headings[0].id).map(region => region.capture?.visualSignature)).size).toBe(2);
    expect(headings.every(region => /^[0-9a-f]{8}$/.test(region.capture?.visualSignature ?? ""))).toBe(true);
    expect(result.frames.slice(1).every(frame => typeof frame.domTimestampMs === "number" && frame.domTimestampMs >= frame.timestampMs)).toBe(true);
    expect(result.frames.slice(1).every(frame => frame.domObservation?.status === "complete" && Number.isFinite(frame.domObservation.documentTimeOrigin))).toBe(true);
    expect(result.events.some(event => event.type === "fcp")).toBe(true);
    expect(result.events.some(event => event.type === "layout-shift" && (event.value ?? 0) > 0)).toBe(true);
    expect(result.events.some(event => event.type === "mutation")).toBe(true);
    expect(result.events.some(event => event.type === "mutation" && event.regionIds?.includes(headings[0].parentId!))).toBe(true);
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

  for (const domDelayMs of [80, 300]) test(`500ms capture cadence includes two ${domDelayMs}ms DOM round trips`, async () => {
    const starts: number[] = [], finishes: number[] = [];
    let snapshotCount = 0, inFlight = 0, maxInFlight = 0;
    const result = await capturePage({ ...config, durationMs: 3100, intervalMs: 500 }, join(directory, `cadence-${domDelayMs}`), undefined, {
      setupContext: async context => {
        await routeFixture('<button id="stable">Stable capture target</button>').setupContext!(context);
        const create = context.newCDPSession.bind(context);
        context.newCDPSession = async page => {
          const session = await create(page), send = session.send.bind(session);
          session.send = (async (method: string, params?: { expression?: string }, options?: { timeout?: number }) => {
            const snapshot = method === "Runtime.evaluate" && params?.expression?.includes("__vaiSnapshot");
            if (!snapshot && method !== "Page.captureScreenshot") return send(method as never, params as never, options);
            const before = snapshot && ++snapshotCount % 2 === 1;
            if (before) starts.push(Date.now());
            maxInFlight = Math.max(maxInFlight, ++inFlight);
            try {
              if (snapshot) await Bun.sleep(domDelayMs);
              const value = await send(method as never, params as never, options);
              // Isolate the two-round-trip cadence contract from endpoint
              // sharing: unknown document identity requires a fresh precheck.
              if (snapshot) delete (value as { result?: { value?: { snapshot?: { documentTimeOrigin?: number } } } }).result?.value?.snapshot?.documentTimeOrigin;
              return value;
            } finally {
              inFlight--;
              if (snapshot && !before) finishes.push(Date.now());
            }
          }) as typeof session.send;
          return session;
        };
      },
    });
    const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
    const intervals = result.frames.slice(2).map((frame, i) => frame.capturedAtEpochMs! - result.frames[i + 1].capturedAtEpochMs!);
    expect(result.frames[0].timestampMs).toBe(0);
    expect(intervals.length).toBeGreaterThanOrEqual(3);
    expect(maxInFlight).toBe(1);
    expect(result.frames.some(frame => frame.regions.some(region => region.selector === "#stable"))).toBe(true);
    if (domDelayMs === 80) {
      expect(median(intervals)).toBeGreaterThan(450);
      expect(median(intervals)).toBeLessThan(620);
    } else {
      // A >600ms sample is already slower than either guard. Start again
      // immediately after its postcheck, without a new 500ms or 100ms sleep.
      const idle = starts.slice(1).map((start, i) => start - finishes[i]);
      expect(median(idle)).toBeLessThan(80);
      expect(median(intervals)).toBeLessThan(800);
    }
  }, 15_000);

  test("frequent browser events do not flood samples between periodic ticks", async () => {
    const starts: number[] = [];
    let snapshots = 0;
    await capturePage({ ...config, durationMs: 1850, intervalMs: 500 }, join(directory, "event-cadence"), undefined, {
      setupContext: async context => {
        await routeFixture('<button>Stable</button><script>setInterval(()=>window.__vaiEvent({type:"mutation",epochMs:Date.now()}),10)</script>').setupContext!(context);
        const create = context.newCDPSession.bind(context);
        context.newCDPSession = async page => {
          const session = await create(page), send = session.send.bind(session);
          session.send = (async (method: string, params?: { expression?: string }, options?: { timeout?: number }) => {
            if (method === "Runtime.evaluate" && params?.expression?.includes("__vaiSnapshot")) {
              if (++snapshots % 2 === 1) starts.push(Date.now());
              await Bun.sleep(10);
            }
            return send(method as never, params as never, options);
          }) as typeof session.send;
          return session;
        };
      },
    });
    expect(starts.length).toBeGreaterThanOrEqual(2);
    expect(starts.length).toBeLessThanOrEqual(4);
    expect(starts.slice(1).every((start, i) => start - starts[i] >= 99)).toBe(true);
  }, 15_000);

  test("emits the saved zero frame before navigation and keeps one live capture object", async () => {
    const output = join(directory, "live-samples");
    let navigationStarted = false, navigationFinished = false, closedAt = 0;
    const snapshots: { capture: CaptureResult; frame: SampleFrame; count: number; title?: string; status?: number }[] = [];
    const result = await capturePage({ ...config, durationMs: 1000, intervalMs: 100 }, output, undefined, {
      setupContext: async context => {
        context.on("close", () => { closedAt = Date.now(); });
        await context.route("https://93.184.216.34/**", async route => {
          navigationStarted = true;
          await Bun.sleep(300);
          await route.fulfill({ contentType: "text/html", body: "<title>Live capture fixture</title><h1>Visible content</h1>" });
          navigationFinished = true;
        });
      },
      onFrame: (frame, capture) => {
        expect(statSync(join(output, frame.screenshot)).size).toBeGreaterThan(0);
        expect(capture.frames.at(-1)).toBe(frame);
        expect(frame.capturedAtEpochMs).toBeGreaterThanOrEqual(capture.startedAtEpochMs!);
        expect(frame.capturedAtEpochMs).toBeLessThanOrEqual(Date.now());
        expect(capture.completedAtEpochMs).toBeUndefined();
        if (!snapshots.length) {
          expect(frame.timestampMs).toBe(0);
          expect(capture.startedAtEpochMs).toBe(frame.capturedAtEpochMs);
          expect(capture.finalUrl).toBe("about:blank");
          expect(navigationStarted).toBe(false);
          expect(navigationFinished).toBe(false);
        }
        snapshots.push({ capture, frame, count: capture.frames.length, title: capture.pageTitle, status: capture.httpStatus });
      },
    });
    expect(snapshots.length).toBe(result.frames.length);
    expect(snapshots.length).toBeGreaterThan(2);
    expect(snapshots.every((snapshot, index) => snapshot.capture === result && snapshot.capture.frames === result.frames && snapshot.capture.events === result.events && snapshot.frame === result.frames[index] && snapshot.count === index + 1)).toBe(true);
    expect(snapshots.some(snapshot => snapshot.title === "Live capture fixture" && snapshot.status === 200)).toBe(true);
    expect(result.finalUrl).toBe(config.url);
    expect(result.completedAtEpochMs).toBeGreaterThanOrEqual(result.frames.at(-1)!.capturedAtEpochMs!);
    expect(result.completedAtEpochMs).toBeLessThanOrEqual(closedAt);
    expect(result.durationMs).toBe(result.completedAtEpochMs! - result.startedAtEpochMs!);
  }, 15_000);

  test("recording progresses while the frame consumer's model promise is pending", async () => {
    let resolveModel!: () => void;
    let modelFinished = false, callbacks = 0;
    const model = new Promise<void>(resolve => { resolveModel = resolve; }).then(() => { modelFinished = true; });
    const pending = capturePage({ ...config, durationMs: 650, intervalMs: 100 }, join(directory, "nonblocking-consumer"), undefined, {
      ...routeFixture("<title>Streaming fixture</title><h1>Record without waiting</h1>"),
      onFrame: () => { callbacks++; expect(modelFinished).toBe(false); return model; },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([pending, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Capture waited for its model consumer")), 4000); })]);
      expect(callbacks).toBe(result.frames.length);
      expect(callbacks).toBeGreaterThan(2);
      expect(modelFinished).toBe(false);
      expect(result.completedAtEpochMs).toBeDefined();
    } finally {
      clearTimeout(timer);
      resolveModel();
      await pending.catch(() => {});
      await model;
    }
  }, 15_000);

  test("a synchronous frame callback failure propagates after browser cleanup", async () => {
    let contextClosed = false, navigationStarted = false;
    let failure: unknown;
    try {
      await capturePage(config, join(directory, "consumer-failure"), undefined, {
        setupContext: async context => {
          context.on("close", () => { contextClosed = true; });
          await context.route("https://93.184.216.34/**", route => { navigationStarted = true; return route.fulfill({ body: "Unreachable" }); });
        },
        onFrame: () => { throw new Error("Consumer failed synchronously"); },
      });
    } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("Consumer failed synchronously");
    expect(contextClosed).toBe(true);
    expect(navigationStarted).toBe(false);
  }, 15_000);

  test("local visual events do not consume the browser observer budget or collide with capture IDs", async () => {
    const html = `<h1>Observer budget fixture</h1><script>setTimeout(async()=>{await Promise.all(Array.from({length:3005},()=>window.__vaiEvent({type:'mutation',epochMs:Date.now(),detail:'Budget fixture'})));window.appReady=true},250)</script>`;
    const result = await capturePage({ ...config, durationMs: 4000, ready: { type: "window-flag", name: "appReady" } }, join(directory, "observer-budget"), undefined, {
      ...routeFixture(html),
      onFrame: (frame, capture) => {
        if (frame.timestampMs === 0) for (let index = 0; index < 3000; index++) capture.events.push({ id: `visual-change-fixture-${index}`, type: "visual-change", timestampMs: 0 });
      },
    });
    expect(result.readyReached).toBe(true);
    expect(result.events.filter(event => event.type === "visual-change")).toHaveLength(3000);
    const browserEvents = result.events.filter(event => !["visual-change", "ready", "timeout"].includes(event.type));
    expect(browserEvents).toHaveLength(3000);
    expect(browserEvents.some(event => event.type === "fcp")).toBe(true);
    expect(browserEvents.some(event => event.detail === "Budget fixture")).toBe(true);
    expect(result.warnings.some(warning => warning.includes("Browser event recording reached the 3,000 event limit"))).toBe(true);
    expect(new Set(result.events.map(event => event.id)).size).toBe(result.events.length);
    const serials = result.events.filter(event => event.type !== "visual-change").map(event => Number(event.id.slice("event-".length))).sort((a, b) => a - b);
    expect(serials).toEqual(Array.from({ length: serials.length }, (_, index) => index + 1));
  }, 15_000);

  test("captures active animation evidence separately from paused and delayed animations", async () => {
    const html = `<style>
      body{margin:0;font:24px Arial}button{display:block;margin:20px;width:220px;height:50px}
      @keyframes drift{from{transform:translateX(0)}to{transform:translateX(80px)}}
      .moving{animation:drift 2s linear infinite alternate}#paused{animation-play-state:paused}
      #delayed{animation-delay:5s;animation-fill-mode:both}#host{display:block;width:300px;height:60px}
      svg{width:220px;height:80px}circle{animation:drift 2s linear infinite alternate}
    </style><button id="moving" class="moving">Moving</button><button id="paused" class="moving">Paused</button>
      <button id="delayed" class="moving">Delayed</button><div id="host" class="moving"></div>
      <svg id="vector"><circle cx="20" cy="30" r="20" fill="red"/></svg>
      <video id="video" style="display:block;width:220px;height:80px;background:gray"></video>
      <script>const shadow=document.querySelector('#host').attachShadow({mode:'open'});shadow.innerHTML='<button id="shadow">Shadow child</button>';setTimeout(()=>shadow.querySelector('button').textContent='Shadow updated',500);</script>`;
    const result = await capturePage({ ...config, durationMs: 1000 }, join(directory, "animations"), undefined, routeFixture(html));
    const regions = result.frames.at(-1)!.regions;
    // The SVG host keeps stable bounds while its child animates. DOM elements
    // whose own bounds/style move across the image are conservatively omitted.
    for (const selector of ["#vector"]) {
      expect(regions.find(region => region.selector === selector)?.capture?.animation).toEqual({ running: true, count: 1 });
    }
    for (const selector of ["#paused", "#delayed"]) {
      expect(regions.find(region => region.selector === selector)?.capture?.animation).toEqual({ running: false, count: 0 });
    }
    expect(regions.find(region => region.selector === "#video")?.capture?.mediaTime).toBe(0);
    expect(result.events.some(event => event.type === "mutation" && event.regionIds?.length)).toBe(true);
    expect(result.warnings.some(warning => warning.includes("DOM bracketing omitted"))).toBe(true);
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
    expect(region.bbox.width).toBeGreaterThan(10);
    expect(region.bbox.width).toBeLessThan(200);
    const dimensions = await sharp(join(directory, "mobile", result.frames.at(-1)!.screenshot)).metadata();
    expect(dimensions.width).toBe(result.viewport.width);
  }, 15_000);

  test("first paint remains image evidence until a later stable DOM bracket", async () => {
    const html = `<style>body{margin:0}#painted{height:900px;background:rgb(12,34,210)}h1{margin:0}</style><main id="painted" hidden><h1 id="first-heading">First visible frame</h1></main><script>window.appReady=false</script>`;
    const output = join(directory, "first-paint-evidence");
    const result = await capturePage({ ...config, ready: { type: "window-flag", name: "appReady" } }, output, undefined, {
      setupContext: async context => {
        await routeFixture(html).setupContext!(context);
        const createSession = context.newCDPSession.bind(context);
        context.newCDPSession = async page => {
          const session = await createSession(page);
          const send = session.send.bind(session) as (method: string, params?: object, options?: object) => Promise<unknown>;
          let screenshots = 0;
          session.send = (async (method: string, params?: object, options?: object) => {
            // Simulate content becoming visible in the screenshot interval,
            // after any earlier DOM evaluation but before compositor capture.
            if (method === "Page.captureScreenshot" && ++screenshots === 2) {
              await send("Runtime.evaluate", { expression: `document.getElementById("painted")?.removeAttribute("hidden")` });
            }
            if (method === "Page.captureScreenshot" && screenshots === 3) await send("Runtime.evaluate", { expression: "window.appReady=true" });
            return send(method, params, options);
          }) as typeof session.send;
          return session;
        };
      },
    });
    expect(result.readyReached).toBe(true);
    const first = result.frames[1];
    const pixel = await sharp(join(output, first.screenshot)).extract({ left: 48, top: 240, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    expect([...pixel]).toEqual([12, 34, 210]);
    expect(first.regions.some(region => region.selector === "#first-heading")).toBe(false);
    expect(first.domObservation?.status).toBe("complete");
    expect(first.domSources?.some(source => source.selector === "#painted")).toBe(false);
    expect(result.frames.at(-1)!.regions.some(region => region.selector === "#first-heading")).toBe(true);
    expect(result.frames.at(-1)!.domSources?.some(source => source.selector === "#painted")).toBe(true);
    expect(first.domBeforeTimestampMs).toBeLessThanOrEqual(first.timestampMs);
    expect(first.domTimestampMs).toBeGreaterThanOrEqual(first.timestampMs);
  }, 15_000);

  test("HUD appearing after the PNG cannot supply earlier regions or DOM source associations", async () => {
    const output = join(directory, "future-hud");
    const html = `<style>body{margin:0;background:rgb(12,34,210)}button{position:absolute;width:200px;height:100px}#stable{left:20px;top:20px}#hud{left:200px;top:200px;background:red}#moving{left:500px;top:200px}</style><button id="stable">Stable</button><button id="hud" hidden>Health +1</button><button id="moving">Moving</button>`;
    const result = await capturePage({ ...config, ready: { type: "window-flag", name: "appReady" } }, output, undefined, {
      setupContext: async context => {
        await routeFixture(html).setupContext!(context);
        const create = context.newCDPSession.bind(context);
        context.newCDPSession = async page => {
          const session = await create(page), send = session.send.bind(session) as (method: string, params?: object, options?: object) => Promise<unknown>;
          let screenshots = 0;
          session.send = (async (method: string, params?: object, options?: object) => {
            if (method !== "Page.captureScreenshot") return send(method, params, options);
            const index = ++screenshots;
            if (index === 3) await send("Runtime.evaluate", { expression: "window.appReady=true" });
            const image = await send(method, params, options);
            if (index === 2) await send("Runtime.evaluate", { expression: "document.querySelector('#hud').hidden=false;document.querySelector('#moving').style.left='600px'" });
            return image;
          }) as typeof session.send;
          return session;
        };
      },
    });
    expect(result.frames).toHaveLength(3);
    const first = result.frames[1], last = result.frames[2];
    expect([...await sharp(join(output, first.screenshot)).extract({ left: 210, top: 210, width: 1, height: 1 }).removeAlpha().raw().toBuffer()]).toEqual([12, 34, 210]);
    expect(first.regions.some(region => region.selector === "#stable")).toBe(true);
    for (const selector of ["#hud", "#moving"]) {
      expect(first.regions.some(region => region.selector === selector)).toBe(false);
      expect(first.domSources?.some(source => source.selector === selector)).toBe(false);
      expect(last.regions.some(region => region.selector === selector)).toBe(true);
    }
    expect(first.domBeforeTimestampMs).toBeLessThanOrEqual(first.timestampMs);
    expect(first.domTimestampMs).toBeGreaterThanOrEqual(first.timestampMs);
    expect([...await sharp(join(output, last.screenshot)).extract({ left: 210, top: 210, width: 1, height: 1 }).removeAlpha().raw().toBuffer()]).toEqual([255, 0, 0]);
  }, 15_000);

  test("responsive image resource changes are rejected even when the img markup and bounds stay the same", async () => {
    const output = join(directory, "responsive-resource");
    let firstPhoto: Region | undefined;
    const html = `<style>body{margin:0}img{display:block;width:200px;height:200px}</style><picture><source id="choice" srcset="/b.svg" media="(min-width:9999px)"><img id="photo" src="/a.svg" alt="Scene"></picture>`;
    const result = await capturePage({ ...config, ready: { type: "window-flag", name: "appReady" } }, output, undefined, {
      setupContext: async context => {
        await routeFixture(html).setupContext!(context);
        for (const [file, color] of [["a.svg", "red"], ["b.svg", "blue"]]) await context.route(`**/${file}`, route => route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="${color}"/></svg>` }));
        const create = context.newCDPSession.bind(context);
        context.newCDPSession = async page => {
          const session = await create(page), send = session.send.bind(session) as (method: string, params?: object, options?: object) => Promise<unknown>;
          let screenshots = 0, snapshots = 0;
          session.send = (async (method: string, params?: { expression?: string }, options?: object) => {
            if (method !== "Page.captureScreenshot") {
              const value = await send(method, params, options);
              if (method === "Runtime.evaluate" && params?.expression?.includes("__vaiSnapshot") && ++snapshots === 1)
                firstPhoto = (value as { result?: { value?: { snapshot?: { regions: Region[] } } } }).result?.value?.snapshot?.regions.find(region => region.selector === "#photo");
              return value;
            }
            const index = ++screenshots;
            if (index === 3) await send("Runtime.evaluate", { expression: "window.appReady=true" });
            const image = await send(method, params, options);
            if (index === 2) await send("Runtime.evaluate", { expression: "(async()=>{document.querySelector('#choice').media='all';await new Promise(requestAnimationFrame);await document.querySelector('#photo').decode()})()", awaitPromise: true });
            return image;
          }) as typeof session.send;
          return session;
        };
      },
    });
    const first = result.frames[1], last = result.frames.at(-1)!;
    expect([...await sharp(join(output, first.screenshot)).extract({ left: 48, top: 48, width: 1, height: 1 }).removeAlpha().raw().toBuffer()]).toEqual([255, 0, 0]);
    expect(first.regions.some(region => region.selector === "#photo")).toBe(false);
    expect(first.domSources?.some(source => source.selector === "#photo")).toBe(false);
    const lastPhoto = last.regions.find(region => region.selector === "#photo");
    expect(firstPhoto?.capture?.resourceSignature).toMatch(/^[0-9a-f]{8}$/);
    expect(lastPhoto?.capture?.resourceSignature).toMatch(/^[0-9a-f]{8}$/);
    expect(firstPhoto?.capture?.resourceSignature).not.toBe(lastPhoto?.capture?.resourceSignature);
    expect(firstPhoto?.snippet).toBe(lastPhoto?.snippet);
    expect(firstPhoto?.bbox).toEqual(lastPhoto?.bbox);
    expect(firstPhoto?.capture?.visualSignature).toBe(lastPhoto?.capture?.visualSignature);
    expect(last.domSources?.find(source => source.selector === "#photo")?.resourceSignature).toMatch(/^[0-9a-f]{8}$/);
    expect([...await sharp(join(output, last.screenshot)).extract({ left: 48, top: 48, width: 1, height: 1 }).removeAlpha().raw().toBuffer()]).toEqual([0, 0, 255]);
  }, 15_000);

  test("a settled pre-DOM timeout permits one fresh image without waiting on another DOM evaluation", async () => {
    const output = join(directory, "pre-dom-timeout");
    let snapshots = 0, pending = false, commandsWhilePending = 0;
    const result = await capturePage({ ...config, durationMs: 3100 }, output, undefined, {
      setupContext: async context => {
        await routeFixture('<style>body{margin:0;background:red}</style><h1>Old DOM</h1>').setupContext!(context);
        const create = context.newCDPSession.bind(context);
        context.newCDPSession = async page => {
          const session = await create(page), send = session.send.bind(session) as (method: string, params?: object, options?: object) => Promise<unknown>;
          session.send = (async (method: string, params?: { expression?: string }, options?: object) => {
            if (pending) commandsWhilePending++;
            if (method === "Runtime.evaluate" && params?.expression?.includes("__vaiSnapshot")) {
              const index = ++snapshots, stale = await send(method, params, options);
              pending = true; await Bun.sleep(1600);
              if (index === 1) await send("Runtime.evaluate", { expression: "document.body.style.background='blue';document.querySelector('h1').textContent='Later DOM'" });
              pending = false; return stale;
            }
            return send(method, params, options);
          }) as typeof session.send;
          return session;
        };
      },
    });
    expect(result.frames).toHaveLength(2); expect(commandsWhilePending).toBe(0);
    const recovery = result.frames[1];
    expect(recovery.regions).toEqual([]); expect(recovery.domSources).toBeUndefined();
    expect(recovery.domBeforeTimestampMs).toBeUndefined(); expect(recovery.domTimestampMs).toBeUndefined();
    expect(recovery.domObservation).toEqual({ status: "unavailable", reason: "precheck-recovery" });
    expect([...await sharp(join(output, recovery.screenshot)).extract({ left: 400, top: 400, width: 1, height: 1 }).removeAlpha().raw().toBuffer()]).toEqual([0, 0, 255]);
    expect(result.durationMs).toBeLessThan(4100);
    expect(result.warnings.some(warning => warning.includes("recovery captured 1 fresh image-only"))).toBe(true);
  }, 15_000);

  test("a late screenshot is discarded and recording resumes with a fresh image", async () => {
    const output = join(directory, "screenshot-timeout");
    let screenshots = 0, pending = false, commandsWhilePending = 0;
    const result = await capturePage({ ...config, durationMs: 6000, ready: { type: "window-flag", name: "appReady" } }, output, undefined, {
      setupContext: async context => {
        await routeFixture('<style>body{margin:0;background:red}</style><h1 id="title">Before stall</h1>').setupContext!(context);
        const create = context.newCDPSession.bind(context);
        context.newCDPSession = async page => {
          const session = await create(page);
          const send = session.send.bind(session) as (method: string, params?: object, options?: object) => Promise<unknown>;
          session.send = (async (method: string, params?: object, options?: object) => {
            if (pending) commandsWhilePending++;
            if (method === "Page.captureScreenshot" && ++screenshots === 2) {
              const stale = await send(method, params, options);
              pending = true;
              await Bun.sleep(3200);
              await send("Runtime.evaluate", { expression: `document.body.style.background='blue';document.querySelector('h1').textContent='After stall';window.appReady=true` });
              pending = false;
              return stale;
            }
            return send(method, params, options);
          }) as typeof session.send;
          return session;
        };
      },
    });
    expect(result.readyReached).toBe(true);
    expect(result.frames).toHaveLength(2);
    expect(result.frames[0].timestampMs).toBe(0);
    expect(result.frames[1].timestampMs).toBeGreaterThan(3000);
    expect(result.frames[1].regions.some(region => region.name === "After stall")).toBe(true);
    const pixel = await sharp(join(output, result.frames[1].screenshot)).extract({ left: 400, top: 400, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    expect([...pixel]).toEqual([0, 0, 255]);
    expect(commandsWhilePending).toBe(0);
    expect(result.warnings.some(warning => warning.includes("1 skipped screenshots"))).toBe(true);
  }, 15_000);

  test("a DOM timeout emits the new PNG without stale geometry and discards the late snapshot", async () => {
    const output = join(directory, "dom-timeout");
    let snapshots = 0;
    const result = await capturePage({ ...config, durationMs: 5000, ready: { type: "window-flag", name: "appReady" } }, output, undefined, {
      setupContext: async context => {
        await routeFixture('<style>body{margin:0;background:red}</style><h1 id="title">Before stall</h1>').setupContext!(context);
        const create = context.newCDPSession.bind(context);
        context.newCDPSession = async page => {
          const session = await create(page);
          const send = session.send.bind(session) as (method: string, params?: object, options?: object) => Promise<unknown>;
          session.send = (async (method: string, params?: { expression?: string }, options?: object) => {
            if (method === "Runtime.evaluate" && params?.expression?.includes("__vaiSnapshot") && ++snapshots === 2) {
              const stale = await send(method, params, options);
              await Bun.sleep(1700);
              await send("Runtime.evaluate", { expression: `document.body.style.background='blue';document.querySelector('h1').textContent='After stall';window.appReady=true` });
              return stale;
            }
            return send(method, params, options);
          }) as typeof session.send;
          return session;
        };
      },
    });
    expect(result.readyReached).toBe(true);
    const imageOnly = result.frames[1];
    expect(imageOnly.regions).toEqual([]);
    expect(imageOnly.domSources).toBeUndefined();
    expect(imageOnly.domTimestampMs).toBeUndefined();
    expect(imageOnly.domObservation).toMatchObject({ status: "unavailable", reason: "postcheck-timeout" });
    if (imageOnly.domObservation?.status !== "unavailable" || imageOnly.domObservation.reason !== "postcheck-timeout") throw new Error("Expected explicit postcheck timeout evidence");
    expect(Number.isFinite(imageOnly.domObservation.documentTimeOrigin)).toBe(true);
    expect(imageOnly.domObservation.beforeTimestampMs).toBeLessThan(imageOnly.timestampMs);
    const pixel = await sharp(join(output, imageOnly.screenshot)).extract({ left: 400, top: 400, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    expect([...pixel]).toEqual([255, 0, 0]);
    expect(result.frames.at(-1)!.regions.some(region => region.name === "After stall")).toBe(true);
    expect(result.warnings.some(warning => warning.includes("1 image-only frames"))).toBe(true);
  }, 15_000);

  test("a late destroyed execution context recovers without publishing stale DOM", async () => {
    const output = join(directory, "late-context-loss");
    let snapshots = 0;
    const result = await capturePage({ ...config, durationMs: 5000, ready: { type: "window-flag", name: "appReady" } }, output, undefined, {
      setupContext: async context => {
        await routeFixture('<style>body{margin:0;background:red}</style><h1 id="title">Before stall</h1>').setupContext!(context);
        const create = context.newCDPSession.bind(context);
        context.newCDPSession = async page => {
          const session = await create(page);
          const send = session.send.bind(session) as (method: string, params?: object, options?: object) => Promise<unknown>;
          session.send = (async (method: string, params?: { expression?: string }, options?: object) => {
            if (method === "Runtime.evaluate" && params?.expression?.includes("__vaiSnapshot") && ++snapshots === 2) {
              await send(method, params, options);
              await Bun.sleep(1700);
              await send("Runtime.evaluate", { expression: `document.body.style.background='blue';document.querySelector('h1').textContent='After stall';window.appReady=true` });
              throw new Error("Execution context was destroyed.");
            }
            return send(method, params, options);
          }) as typeof session.send;
          return session;
        };
      },
    });
    expect(result.readyReached).toBe(true);
    const imageOnly = result.frames[1];
    expect(imageOnly.regions).toEqual([]);
    expect(imageOnly.domSources).toBeUndefined();
    expect(imageOnly.domTimestampMs).toBeUndefined();
    const pixel = await sharp(join(output, imageOnly.screenshot)).extract({ left: 400, top: 400, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    expect([...pixel]).toEqual([255, 0, 0]);
    expect(result.frames.at(-1)!.regions.some(region => region.name === "After stall")).toBe(true);
    expect(result.warnings.some(warning => warning.includes("1 image-only frames"))).toBe(true);
  }, 15_000);

  test("a permanently stalled screenshot ends at the capture deadline without queued retries", async () => {
    let screenshots = 0, commandsAfterStall = 0, pending = false, closed = false;
    const result = await capturePage({ ...config, durationMs: 900, intervalMs: 100 }, join(directory, "permanent-stall"), undefined, {
      setupContext: async context => {
        await routeFixture().setupContext!(context);
        context.on("close", () => { closed = true; });
        const create = context.newCDPSession.bind(context);
        context.newCDPSession = async page => {
          const session = await create(page);
          const send = session.send.bind(session) as (method: string, params?: object, options?: object) => Promise<unknown>;
          session.send = (async (method: string, params?: object, options?: object) => {
            if (pending) commandsAfterStall++;
            if (method === "Page.captureScreenshot" && ++screenshots === 3) { pending = true; return new Promise(() => {}); }
            return send(method, params, options);
          }) as typeof session.send;
          return session;
        };
      },
    });
    expect(result.frames).toHaveLength(2);
    expect(result.durationMs).toBeGreaterThanOrEqual(900);
    expect(result.durationMs).toBeLessThan(1600);
    expect(commandsAfterStall).toBe(0);
    expect(closed).toBe(true);
    expect(result.warnings.some(warning => warning.includes("1 skipped screenshots"))).toBe(true);
  }, 15_000);

  test("observer exceptions and closed targets remain fatal", async () => {
    for (const failure of ["observer", "closed"] as const) {
      let observed: unknown;
      try { await capturePage(config, join(directory, `fatal-${failure}`), undefined, {
        setupContext: async context => {
          await routeFixture().setupContext!(context);
          const create = context.newCDPSession.bind(context);
          context.newCDPSession = async page => {
            const session = await create(page);
            const send = session.send.bind(session) as (method: string, params?: object, options?: object) => Promise<unknown>;
            session.send = (async (method: string, params?: { expression?: string }, options?: object) => {
              if (method === "Runtime.evaluate" && params?.expression?.includes("__vaiSnapshot")) {
                if (failure === "observer") return { result: {}, exceptionDetails: { text: "Observer failure" } };
                throw new Error("Target page, context or browser has been closed");
              }
              return send(method, params, options);
            }) as typeof session.send;
            return session;
          };
        },
      }); } catch (error) { observed = error; }
      expect(observed).toBeInstanceOf(Error);
      expect((observed as Error).message).toContain(failure === "observer" ? "capture observer failed" : "browser has been closed");
    }
  }, 15_000);

  test("inferred HTTPS retries a real HTTP-only target once within the original capture window", async () => {
    const paths: string[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      paths.push(new URL(request.url).pathname);
      return new Response('<h1 id="ready">HTTP fallback content</h1>', { headers: { "content-type": "text/html" } });
    } });
    const input = `//127.0.0.1:${server.port}/app?q=1#route`;
    try {
      const result = await capturePage(parseConfig({ ...config, url: input, network: "local", durationMs: 4000,
        ready: { type: "selector", selector: "#ready" } }), join(directory, "http-fallback"));
      expect(result.finalUrl).toBe(`http:${input}`);
      expect(result.readyReached).toBe(true);
      expect(result.frames.filter(frame => frame.timestampMs === 0)).toHaveLength(1);
      expect(result.frames.at(-1)!.regions.some(region => region.selector === "#ready" && region.name.includes("fallback"))).toBe(true);
      expect(result.durationMs).toBeLessThan(4100);
      expect(result.warnings.filter(warning => warning.includes("Retrying once using HTTP"))).toHaveLength(1);
      expect(paths).toContain("/app");
      paths.length = 0;
      let error: unknown;
      try { await capturePage(parseConfig({ ...config, url: `https:${input}`, network: "local" }), join(directory, "explicit-https")); }
      catch (failure) { error = failure; }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("Navigation failed");
      expect(paths).toEqual([]);
    } finally { await server.stop(true); }
  }, 15_000);

  test("a failed HTTPS redirect cannot retry the original host over HTTP", async () => {
    const navigations: string[] = [];
    let error: unknown;
    try { await capturePage(parseConfig({ ...config, url: "93.184.216.34/fixture" }), join(directory, "redirect-no-downgrade"), undefined, {
      setupContext: async context => {
        await context.route("**/*", route => {
          const url = route.request().url(); navigations.push(url);
          if (url === "https://93.184.216.34/fixture") return route.fulfill({ status: 302, headers: { location: "https://93.184.216.34/unavailable" } });
          return route.abort("connectionrefused");
        });
      },
    }); } catch (failure) { error = failure; }
    expect(error).toBeInstanceOf(Error);
    expect(navigations).toContain("https://93.184.216.34/fixture");
    expect(navigations.some(url => url.startsWith("http:"))).toBe(false);
  }, 15_000);

  test("a screenshot crossing HTTP recovery is discarded before pairing it with the new DOM", async () => {
    const output = join(directory, "fallback-crossing-frame");
    let screenshots = 0;
    const result = await capturePage(parseConfig({ ...config, url: "93.184.216.34/fixture", durationMs: 3000, intervalMs: 100,
      ready: { type: "selector", selector: "#ready" } }), output, undefined, {
      setupContext: async context => {
        await context.route("**/*", async route => {
          if (route.request().url().startsWith("https:")) { await Bun.sleep(300); await route.abort("connectionrefused"); }
          else await route.fulfill({ contentType: "text/html", body: '<style>body{margin:0;background:blue}</style><h1 id="ready">Recovered content</h1>' });
        });
        const create = context.newCDPSession.bind(context);
        context.newCDPSession = async page => {
          const session = await create(page);
          const send = session.send.bind(session) as (method: string, params?: object, options?: object) => Promise<unknown>;
          session.send = (async (method: string, params?: object, options?: object) => {
            const result = await send(method, params, options);
            if (method === "Page.captureScreenshot" && ++screenshots === 2) await Bun.sleep(650);
            return result;
          }) as typeof session.send;
          return session;
        };
      },
    });
    expect(result.readyReached).toBe(true);
    expect(result.frames).toHaveLength(2);
    const pixel = await sharp(join(output, result.frames[1].screenshot)).extract({ left: 400, top: 400, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    expect([...pixel]).toEqual([0, 0, 255]);
    expect(result.frames[1].regions.some(region => region.selector === "#ready")).toBe(true);
  }, 15_000);

  test("bounded DOM hit samples retain real shadow/frame sources and inaccessible hosts", async () => {
    const deep = (id: string, left: number) => `<section id="${id}" class="tile" style="left:${left}px;top:192px">${"<div>".repeat(8)}<button style="width:192px;height:192px">Deep action</button>${"</div>".repeat(8)}</section>`;
    const html = `<style>body{margin:0}.tile{position:absolute;top:0;width:192px;height:192px;box-sizing:border-box;margin:0;border:0}#ordinary{left:0}#shadow{left:192px}#closed{left:384px}#canvas{left:576px}#same{left:768px}#cross{left:960px}#covered,#opaque{left:1152px}#opaque{background:black;z-index:2}#invisible{position:fixed;inset:0;opacity:0;z-index:99;background:red}</style>
      <button class="tile" id="ordinary">Visible action</button><div class="tile" id="shadow"></div><div class="tile" id="closed"></div><canvas class="tile" id="canvas"></canvas>
      <iframe class="tile" id="same" srcdoc="<style>body{margin:0}button{width:192px;height:192px}</style><button id='frame-button'>Frame action</button>"></iframe><iframe class="tile" id="cross" src="https://1.1.1.1/frame"></iframe>
      <button class="tile" id="covered">Covered action</button><div class="tile" id="opaque"></div><div id="invisible"></div>
      ${deep("deep-anchor", 0)}${deep("deep-other", 192)}
      <script>document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<button id="inner" style="width:192px;height:192px">Shadow action</button>';document.querySelector('#closed').attachShadow({mode:'closed'}).innerHTML='<button id="secret-inner" style="width:192px;height:192px">Closed action</button>';const ctx=document.querySelector('canvas').getContext('2d');ctx.fillStyle='blue';ctx.fillRect(0,0,300,150);setTimeout(()=>{const sources=window.__vaiSnapshot({type:'timeout'}).domSources;window.appReady=sources.filter(source=>!source.selector.includes('>>>')&&!source.selector.includes('::frame')).every(source=>{const matches=document.querySelectorAll(source.selector);return matches.length===1&&source.points.every(point=>document.elementsFromPoint(point.x,point.y).find(element=>element.checkVisibility({opacityProperty:true,visibilityProperty:true}))===matches[0])})},500)</script>`;
    const result = await capturePage({ ...config, ready: { type: "window-flag", name: "appReady" } }, join(directory, "source-samples"), undefined, {
      setupContext: async context => {
        await routeFixture(html).setupContext!(context);
        await context.route("https://1.1.1.1/**", route => route.fulfill({ contentType: "text/html", body: `<button id="cross-secret">Cross-origin content</button>` }));
      },
    });
    expect(result.readyReached).toBe(true);
    const sources = result.frames.at(-1)!.domSources!;
    expect(sources.length).toBeLessThanOrEqual(128);
    expect(sources.reduce((sum, source) => sum + source.points.length, 0)).toBeLessThanOrEqual(256);
    for (const selector of ["#ordinary", "#shadow >>> #inner", "#closed", "#canvas", "#same ::frame #frame-button", "#cross", "#opaque"]) {
      expect(sources.map(source => source.selector)).toContain(selector);
      const source = sources.find(item => item.selector === selector)!;
      expect(source.points.length).toBeGreaterThan(0);
      expect(source.snippet!.length).toBeLessThanOrEqual(1500);
      expect(source.points.every(point => point.x >= source.bbox.x && point.y >= source.bbox.y && point.x <= source.bbox.x + source.bbox.width && point.y <= source.bbox.y + source.bbox.height)).toBe(true);
    }
    expect(sources.some(source => /#covered|#invisible|secret-inner|cross-secret/.test(source.selector))).toBe(false);
    expect(sources.find(source => source.selector === "#closed")!.snippet).not.toContain("Closed action");
    const deepSources = sources.filter(source => source.name === "Deep action");
    expect(deepSources).toHaveLength(2);
    expect(deepSources.every(source => /^#deep-(anchor|other) > /.test(source.selector))).toBe(true);
    const deepRegions = result.frames.at(-1)!.regions.filter(region => region.name === "Deep action");
    expect(deepRegions).toHaveLength(2);
    expect(deepRegions.every(region => region.selector === deepSources.find(source => source.id === region.id)?.selector)).toBe(true);
    const sameId = result.frames.flatMap(frame => frame.domSources ?? []).filter(source => source.selector === "#ordinary").map(source => source.id);
    expect(new Set(sameId).size).toBe(1);
  }, 15_000);

  test("unreached readiness is reported and private subresource traffic is blocked", async () => {
    const html = `<h1>Public fixture</h1><img src="http://127.0.0.1:12345/private"><script>fetch('http://169.254.169.254/latest/meta-data').catch(()=>{})</script>`;
    const result = await capturePage({ ...config, durationMs: 1000, ready: { type: "window-flag", name: "neverReady" } }, join(directory, "blocked"), undefined, routeFixture(html));
    expect(result.readyReached).toBe(false);
    expect(result.warnings.some(warning => warning.includes("blocked"))).toBe(true);
    expect(result.warnings.some(warning => warning.includes("not reached"))).toBe(true);
  }, 15_000);

  test("source evidence remains bounded when every grid point hits a different element", async () => {
    const html = `<style>body{margin:0;display:grid;grid-template-columns:repeat(15,96px)}button{width:96px;height:96px}</style>${Array.from({ length: 150 }, (_, index) => `<button id="tile-${index}">Tile ${index}</button>`).join("")}<script>window.appReady=true</script>`;
    const result = await capturePage({ ...config, ready: { type: "window-flag", name: "appReady" } }, join(directory, "source-limit"), undefined, routeFixture(html));
    const sources = result.frames.at(-1)!.domSources!;
    expect(sources).toHaveLength(128);
    expect(sources.every(source => source.points.length === 1 && source.selector.startsWith("#tile-"))).toBe(true);
    expect(sources.reduce((sum, source) => sum + (source.snippet?.length ?? 0), 0)).toBeLessThanOrEqual(128 * 1500);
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
      const target = new URL("/redirect", site.url); target.hostname = "localhost";
      for (const device of ["desktop", "mobile"] as const) results.push(await capturePage({ ...config, device, url: target.href, network: "local", ready: { type: "window-flag", name: "appReady" } }, join(directory, `local-${device}`)));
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

  test("localizes text runs, tiny surfaces, open shadow controls and accessible frame content", async () => {
    const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>
      body{margin:0;font:20px Arial}#hero{margin:0;padding:60px;width:1100px;height:220px;font-size:110px;line-height:1.1}
      #dot{position:absolute;left:700px;top:400px;width:4px;height:4px;background:red}
      #shadow{position:absolute;left:30px;top:400px}iframe{position:absolute;left:800px;top:500px;width:300px;height:180px;border:0}
      #covered{position:absolute;left:600px;top:350px}#overlay{position:absolute;left:590px;top:340px;width:250px;height:50px;background:white;z-index:10}
    </style><h1 id="hero">Extraordinary visual details</h1><span id="dot"></span><div id="shadow"></div>
    <p id="covered">Hidden underneath</p><div id="overlay"></div><div style="opacity:0"><button>Invisible action</button></div>
    <iframe srcdoc="<button style='font-size:20px'>Frame action</button>"></iframe>
    <script>document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<button style="font-size:20px">Shadow action</button>';setTimeout(()=>window.appReady=true,400)</script>`;
    const result = await capturePage({ ...config, ready: { type: "window-flag", name: "appReady" } }, join(directory, "localized"), undefined, routeFixture(html));
    const regions = result.frames.at(-1)!.regions;
    const text = regions.filter(region => region.selector === "#hero");
    expect(text.length).toBeGreaterThan(3);
    expect(text.every(region => region.kind === "text" && region.parentId && region.bbox.width <= 320 && region.bbox.height < 160)).toBe(true);
    expect(regions.some(region => region.selector === "#dot" && region.kind === "surface" && region.bbox.width === 4)).toBe(true);
    expect(regions.some(region => region.kind === "control" && region.name === "Shadow action" && region.selector?.includes(">>>"))).toBe(true);
    const frameControl = regions.find(region => region.kind === "control" && region.name === "Frame action");
    expect(frameControl?.bbox.x).toBeGreaterThanOrEqual(800);
    expect(frameControl?.bbox.y).toBeGreaterThanOrEqual(500);
    expect(regions.some(region => region.name.includes("Hidden underneath") || region.name === "Invisible action")).toBe(false);
  }, 15_000);

  test("spatial selection keeps a late hero after a dense navigation instead of taking the first40 elements", async () => {
    const nav = Array.from({ length: 100 }, (_, index) => `<a href="#${index}" style="display:inline-block;width:90px;height:24px">Link ${index}</a>`).join("");
    const html = `<style>body{margin:0;font:14px Arial}nav{width:900px}h1{position:absolute;left:1000px;top:600px;font:48px Arial}</style><nav>${nav}</nav><h1 id="late">Late hero</h1>`;
    const result = await capturePage({ ...config, durationMs: 1000 }, join(directory, "coverage"), undefined, routeFixture(html));
    const regions = result.frames.at(-1)!.regions;
    expect(regions.length).toBeLessThanOrEqual(80);
    expect(regions.some(region => region.selector === "#late" && region.kind === "text")).toBe(true);
    expect(regions.some(region => region.kind === "control")).toBe(true);
  }, 15_000);

  test("transparent pointer interceptors do not hide visible text while opaque overlays still do", async () => {
    const html = `<style>body{margin:0;font:40px Arial}h1{position:absolute;left:60px;top:100px;margin:0;font-size:100px}#clear-title{top:300px}#hidden-title{top:500px}#invisible{position:fixed;inset:0;z-index:30;opacity:0;pointer-events:auto;background:red}#transparent{position:absolute;left:0;top:280px;width:100%;height:140px;z-index:20;background:transparent;pointer-events:auto}#opaque{position:absolute;left:0;top:490px;width:100%;height:150px;z-index:20;background:white}</style>
      <div style="display:contents;overflow:clip"><h1 id="hero">Visible heading</h1><h1 id="clear-title">Clear heading</h1><h1 id="hidden-title">Covered heading</h1></div><div id="opaque"></div><div id="transparent"></div><div id="invisible"><span>Invisible interceptor content</span></div>`;
    const result = await capturePage({ ...config, durationMs: 1000 }, join(directory, "transparent-interceptor"), undefined, routeFixture(html));
    const regions = result.frames.at(-1)!.regions;
    expect(regions.some(region => region.selector === "#hero" && region.kind === "text")).toBe(true);
    expect(regions.some(region => region.selector === "#clear-title" && region.kind === "text")).toBe(true);
    expect(regions.some(region => region.selector === "#hidden-title")).toBe(false);
    expect(regions.some(region => region.name.includes("Invisible interceptor"))).toBe(false);
  }, 15_000);

  test("captures bounded inert DOM snippets without changing the page or sending markup to Jev", async () => {
    const html = `<style>body{font:22px Arial}#source{width:400px;padding:12px;background:#eee}input,textarea,select{display:block;width:200px}count-runs{display:block;padding:10px}</style>
      <h1 id="heading" data-testid="SNIPPET_ONLY_SENTINEL">Safe &lt;preview&gt; &amp; text</h1>
      <div id="source" role="button" onclick="window.eventHandlerSentinel=1"><span>Source control</span><input id="secret" type="password" value="FORM_VALUE_SENTINEL" onfocus="window.eventHandlerSentinel=2"><textarea>TEXTAREA_VALUE_SENTINEL</textarea><select><option selected>SELECT_VALUE_SENTINEL</option></select><a href="javascript:window.eventHandlerSentinel=3">Unsafe link</a><script>window.scriptSentinel='SCRIPT_VALUE_SENTINEL'</script></div>
      <button id="long" style="display:block;width:220px;height:40px;overflow:hidden" title="${"x".repeat(3000)}">Long attribute ${"&amp;".repeat(600)}</button><count-runs role="button">Custom control</count-runs>
      <script>window.constructed=0;customElements.define('count-runs',class extends HTMLElement{constructor(){super();window.constructed++}});const original=document.querySelector('#source').outerHTML;let mutations=0;new MutationObserver(records=>mutations+=records.length).observe(document.querySelector('#source'),{subtree:true,attributes:true,childList:true,characterData:true});setTimeout(()=>{window.appReady=mutations===0&&document.querySelector('#source').outerHTML===original&&document.querySelector('#secret').value==='FORM_VALUE_SENTINEL'&&window.constructed===1},600)</script>`;
    const output = join(directory, "snippets");
    const capture = await capturePage({ ...config, ready: { type: "window-flag", name: "appReady" } }, output, undefined, routeFixture(html));
    expect(capture.readyReached).toBe(true);
    const frame = capture.frames.at(-1)!;
    expect(frame.regions.every(region => typeof region.snippet === "string" && region.snippet.length <= 1500)).toBe(true);
    const source = frame.regions.find(region => region.selector === "#source")!;
    expect(source.snippet).toContain('<div id="source" role="button">');
    expect(source.snippet).toContain("<span>Source control</span>");
    for (const forbidden of ["onclick", "onfocus", "javascript:", "<script", "FORM_VALUE_SENTINEL", "TEXTAREA_VALUE_SENTINEL", "SELECT_VALUE_SENTINEL", "SCRIPT_VALUE_SENTINEL"]) expect(source.snippet).not.toContain(forbidden);
    const heading = frame.regions.find(region => region.selector === "#heading")!;
    expect(heading.snippet).toContain("Safe &lt;preview&gt; &amp; text");
    expect(heading.snippet).toContain("SNIPPET_ONLY_SENTINEL");
    const long = frame.regions.find(region => region.selector === "#long")!;
    expect(long.snippetTruncated).toBe(true);
    expect(long.snippet!.length).toBeGreaterThan(1400);
    expect(long.snippet).toEndWith("</button>");
    expect(frame.domSources?.length).toBeGreaterThan(0);
    frame.domSources![0].snippet = "DOM_SOURCE_ONLY_SENTINEL";
    let calls = 0;
    await scoreWithJev(frame, [heading], undefined, output, { apiKey: "test-only", refineLimit: 1, fetch: async (_url, init) => {
      calls++;
      const payload = await readJevRequest(init), body = JSON.stringify(payload);
      expect(body).not.toContain("SNIPPET_ONLY_SENTINEL");
      expect(body).not.toContain("DOM_SOURCE_ONLY_SENTINEL");
      expect(body).not.toContain("snippet");
      return Response.json(payload.questions.score_0 ? { model: "jev-1.14.0", answers: { score_0: { type: "score", score: 3 }, reason_0: { type: "choice", choice: "content" } } }
        : { model: "jev-1.14.0", answers: { box_0: { type: "box", box: { left: 0.1, right: 0.8, top: 0.1, bottom: 0.8 }, confidence: 0.9 }, visible_0: { type: "noul", noul: 0.9 } } });
    } });
    expect(calls).toBe(2);
  }, 15_000);

  test("local WebSockets complete a real handshake and render live data", async () => {
    let upgrades = 0;
    const site = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch(request, server) {
        if (new URL(request.url).pathname === "/live") { upgrades++; if (server.upgrade(request)) return; }
        return new Response(`<h1 id="live">Connecting</h1><script>const ws=new WebSocket('ws://'+location.host+'/live');ws.onmessage=e=>{document.querySelector('h1').textContent=e.data;window.appReady=true}</script>`, { headers: { "content-type": "text/html" } });
      },
      websocket: { open(socket) { socket.send("Live connected"); }, message() {} },
    });
    try {
      const result = await capturePage({ ...config, url: site.url.href, durationMs: 3000, network: "local", ready: { type: "window-flag", name: "appReady" } }, join(directory, "websocket"));
      expect(upgrades).toBe(1);
      expect(result.readyReached).toBe(true);
      expect(result.frames.at(-1)!.regions.some(region => region.name === "Live connected")).toBe(true);
    } finally { site.stop(true); }
  }, 15_000);
});
