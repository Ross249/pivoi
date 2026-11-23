import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { captureOptionsSchema, cssSelector, timestampMs, type Clock, type TimestampMs } from "@pivoi/contracts";
import { captureWindow } from "../../packages/02-driver-cdp/src/capture-window.ts";
import { loadingProbeSource } from "../../packages/02-driver-cdp/src/loading-probe.ts";

function harness(extra: Record<string, unknown> = {}, confirm?: (ms: TimestampMs, signal: AbortSignal) => Promise<boolean>) {
  let now = 0;
  const timers = new Map<() => void, number>();
  const clock: Clock = {
    now: () => timestampMs(now),
    after(ms, fn) { timers.set(fn, now + ms); return () => { timers.delete(fn); }; },
  };
  function advance(to: number) {
    for (;;) {
      const next = [...timers].sort((a, b) => a[1] - b[1])[0];
      if (!next || next[1] > to) break;
      now = next[1]; timers.delete(next[0]); next[0]();
    }
    now = to;
  }
  const options = captureOptionsSchema.parse({
    url: "https://game.test", viewport: { width: 800, height: 600 }, throttle: "none",
    quietMs: 500, ...extra,
  });
  const abort = new AbortController();
  const window = captureWindow(clock, clock.now(), options, abort.signal, undefined, confirm);
  window.navigationCommitted("main");
  const paintAndLoad = () => {
    window.domState(false, false);
    window.domContentLoaded();
    window.firstPaint();
    window.load();
  };
  const moveThrough = (to: number) => {
    while (now + 100 < to) { advance(now + 100); window.visualChange(); }
    advance(to);
  };
  return { window, advance, paintAndLoad, moveThrough, abort, timers };
}

test("READY-1 a quiet white document must not settle just because navigation committed", async () => {
  const { window, advance } = harness();
  let ended = false;
  void window.settled.then(() => { ended = true; });
  window.domState(false, false);
  window.domContentLoaded();
  window.load();
  advance(14_999);
  await Promise.resolve();
  assert.equal(ended, false, "Navigation and the absence of motion are not evidence of first contentful paint.");
  advance(15_000);
  assert.equal(await window.settled, "HARD_TIMEOUT");
  assert.equal(window.limitMs, 15_000);
});

test("READY-2 slow FCP and a pending stylesheet do not hit the former 8s cold-start cap", async () => {
  const { window, advance } = harness();
  window.domState(false, false);
  window.request("styles", "load");
  advance(9_000);
  assert.equal(window.readyAtMs, undefined);
  window.request("styles", "ignore");
  window.domContentLoaded();
  window.firstPaint();
  window.visualChange();
  advance(9_800);
  assert.equal(window.readyAtMs, undefined);
  window.load();
  assert.equal(await window.settled, "QUIET");
  assert.equal(window.readyAtMs, 9_800);
});

test("READY-3 network/CPU quiet must both be current when load arrives; two background requests are tolerated", async () => {
  const { window, advance } = harness();
  window.domState(false, false);
  window.firstPaint();
  advance(600);
  for (const id of ["a", "b", "c"]) window.request(id, "request");
  advance(800);
  window.load();
  window.request("c", "ignore");
  advance(1100);
  window.longTask(timestampMs(1090));
  advance(1200);
  window.request("a", "ignore");
  window.request("d", "request");
  advance(1589);
  assert.equal(window.readyAtMs, undefined);
  advance(1590);
  assert.equal(window.readyAtMs, 1590);
  assert.equal(await window.settled, "QUIET");
});

test("READY-4 the stalled-image bypass needs DCL + FCP and three continuous quiet seconds; it cannot bypass a stylesheet", async () => {
  const { window, advance } = harness();
  window.request("hung.png", "request");
  window.request("styles", "load");
  window.domState(false, false);
  window.firstPaint();
  advance(500);
  window.domContentLoaded();
  advance(4000);
  assert.equal(window.readyAtMs, undefined);
  window.request("styles", "ignore");
  advance(6600);
  window.longTask(timestampMs(6600));
  advance(9599);
  assert.equal(window.readyAtMs, undefined);
  advance(9600);
  assert.equal(window.readyAtMs, 9600);
  assert.equal(await window.settled, "QUIET");
});

test("READY-5 motion uses only the tail, and neither a new loader nor late scene fetches undo readiness", async () => {
  const { window, advance, paintAndLoad, moveThrough } = harness();
  paintAndLoad();
  moveThrough(500);
  assert.equal(window.readyAtMs, 500);
  advance(550);
  window.request("lazy.glb", "scene");
  window.domState(true, false);
  window.longTask(timestampMs(550));
  moveThrough(3500);
  assert.equal(window.readyAtMs, 500);
  assert.equal(await window.settled, "READY_WINDOW");
  assert.equal(window.limitMs, 3500);
});

test("READY-6 manual selectors remain authoritative over overlay detection, not over native signals", async () => {
  const hidden = harness({ wait: { state: "hidden", selector: ".veil" } });
  hidden.paintAndLoad();
  hidden.window.domState(false, false);
  hidden.advance(2000);
  assert.equal(hidden.window.readyAtMs, undefined);
  hidden.window.domState(false, true);
  hidden.advance(2400);
  hidden.window.domState(true, false);
  assert.equal(hidden.window.readyAtMs, 2400);
  hidden.advance(2900);
  assert.equal(await hidden.window.settled, "QUIET");

  const visible = harness({ wait: { state: "visible", selector: "#hud" } });
  visible.paintAndLoad();
  visible.window.request("world.wasm", "scene");
  visible.window.domState(true, true);
  visible.advance(2000);
  assert.equal(visible.window.readyAtMs, undefined);
  visible.window.request("world.wasm", "ignore");
  visible.advance(2500);
  assert.equal(visible.window.readyAtMs, 2500);
  visible.advance(3000);
  assert.equal(await visible.window.settled, "QUIET");
});

test("READY-7 a completed overlay or heavy scene gets a tail even when no visual motion follows", async () => {
  const { window, advance, paintAndLoad } = harness();
  paintAndLoad();
  window.domState(true, false);
  window.request("scene.data", "scene");
  advance(9_000);
  window.request("scene.data", "ignore");
  advance(10_000);
  assert.equal(window.readyAtMs, undefined);
  window.domState(false, false);
  assert.equal(window.readyAtMs, 10_000);
  advance(10_500);
  assert.equal(await window.settled, "QUIET");
  assert.equal(window.limitMs, 10_500);
});

test("READY-8 CPU confirmation cannot latch against stale network or a replaced document; abort cleans pending checks", async () => {
  const checked = Promise.withResolvers<boolean>();
  const { window, advance, paintAndLoad, abort, timers } = harness({}, () => checked.promise);
  paintAndLoad();
  advance(500);
  assert.equal(window.readyAtMs, undefined);
  window.request("scene", "scene", "main");
  checked.resolve(true);
  await Promise.resolve();
  assert.equal(window.readyAtMs, undefined);
  window.request("next.css", "load", "next");
  window.navigationCommitted("next");
  assert.equal(window.hasPaint, false);
  advance(1200);
  assert.equal(window.readyAtMs, undefined);
  abort.abort("test cancellation");
  assert.equal(await window.settled, "HARD_TIMEOUT");
  assert.equal(timers.size, 0);

  const pending = Promise.withResolvers<boolean>();
  const confirmations: AbortSignal[] = [];
  const next = harness({}, (_ms, signal) => { confirmations.push(signal); return pending.promise; });
  next.paintAndLoad();
  next.advance(500);
  next.window.navigationCommitted("replacement");
  assert.equal(confirmations[0]?.aborted, true);
  next.paintAndLoad();
  next.advance(1000);
  next.abort.abort("test cancellation");
  assert.equal(confirmations[1]?.aborted, true);
  pending.resolve(true);
  assert.equal(await next.window.settled, "HARD_TIMEOUT");
  assert.equal(next.window.readyAtMs, undefined);
  assert.equal(next.timers.size, 0);
});

test("LOAD-7 manual visibility follows all matches; inline progress and offscreen splash do not count as overlays", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const source = loadingProbeSource({ state: "hidden", selector: cssSelector(".veil") });
    await page.addInitScript(`window.pivoiCaptureRecord = payload => { window.observation = JSON.parse(payload); }; ${source}`);
    const html = '<span role="progressbar">HUD</span><div class="splash" style="position:fixed;inset:0;transform:translateX(101%)"></div><main></main>';
    await page.goto(`data:text/html,${encodeURIComponent(html)}`);
    async function state(overlay: boolean, match: boolean) {
      await page.waitForFunction(expected => {
        const obs = (window as Window & { observation?: { overlay: boolean; match: boolean } }).observation;
        return obs?.overlay === expected.overlay && obs.match === expected.match;
      }, { overlay, match }, { timeout: 1500 });
    }
    await state(false, false);
    await page.locator("main").evaluate(el => { el.innerHTML = '<i class="veil">A</i><i class="veil">B</i>'; });
    await state(false, true);
    await page.locator(".veil").first().evaluate(el => el.remove());
    await page.locator(".splash").evaluate(el => { el.style.transform = "none"; });
    await state(true, true);
    await page.locator("main").evaluate(el => { el.style.opacity = "0"; });
    await state(true, false);
    await page.locator(".splash").evaluate(el => el.remove());
    await state(false, false);
  } finally { await browser.close(); }
});

test("READY-9 both caps are from cold start, and --timeout overrides the total even during the tail", async () => {
  for (const [options, limit] of [
    [{ throttle: "4g" }, 20_000], [{ maxWaitForFcpMs: 900 }, 900], [{ throttle: "4g", timeoutMs: 30_000 }, 15_000],
    [{ timeoutMs: 500, maxWaitForFcpMs: 900 }, 500],
  ] as const) {
    const blank = harness(options);
    assert.equal(blank.window.limitMs, limit);
    blank.advance(limit);
    assert.equal(await blank.window.settled, "HARD_TIMEOUT");
  }
  for (const [options, limit] of [[{}, 60_000], [{ maxWaitForLoadMs: 45_000 }, 45_000]] as const) {
    const slow = harness(options);
    slow.paintAndLoad();
    slow.window.request("world", "scene");
    slow.advance(limit);
    assert.equal(await slow.window.settled, "HARD_TIMEOUT");
    assert.equal(slow.window.limitMs, limit);
  }
  const bounded = harness({ timeoutMs: 8000, maxWaitForLoadMs: 45_000 });
  bounded.paintAndLoad();
  bounded.window.domState(true, false);
  bounded.advance(7800);
  bounded.window.domState(false, false);
  bounded.moveThrough(8000);
  assert.equal(bounded.window.readyAtMs, 7800);
  assert.equal(await bounded.window.settled, "HARD_TIMEOUT");
  assert.equal(bounded.window.limitMs, 8000);
});

test("LOAD-9 classless full-viewport fixed loading overlays are detected without matching prose, headers or non-loading modals", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const source = loadingProbeSource(undefined);
    await page.addInitScript(`window.pivoiCaptureRecord = payload => { window.observation = JSON.parse(payload); }; ${source}`);
    const prose = "Loading performance matters when building responsive interfaces. ".repeat(4);
    const html = `
      <header style="position:fixed;inset:0 0 auto 0;height:64px">Loading ...</header>
      <main style="min-height:100vh">Loading ...</main>
      <div id="prose" style="position:fixed;inset:0;z-index:10">${prose}</div>
      <div id="modal" style="position:fixed;inset:0;z-index:20">Welcome to the studio</div>
    `;
    await page.goto(`data:text/html,${encodeURIComponent(html)}`);
    async function expectOverlay(expected: boolean) {
      await page.waitForFunction(value => {
        const obs = (window as Window & { observation?: { overlay: boolean } }).observation;
        return obs?.overlay === value;
      }, expected, { timeout: 1500 });
    }
    await expectOverlay(false);

    await page.evaluate(() => {
      const veil = document.createElement("div");
      veil.id = "veil";
      veil.style.cssText = "position:fixed;inset:0;z-index:9999;display:grid;place-items:center";
      veil.innerHTML = "<div><div>TypeSafeAI 1.1</div><div>Loading ...</div><div>Image Assets, Copy 0%</div></div>";
      document.body.append(veil);
    });
    await expectOverlay(true);

    await page.locator("#veil").evaluate(el => { el.textContent = "Hero headline ready"; });
    await expectOverlay(false);

    await page.locator("#veil").evaluate(el => { el.textContent = "載入中 45%"; });
    await expectOverlay(true);

    await page.locator("#veil").evaluate(el => { el.remove(); });
    await expectOverlay(false);
  } finally { await browser.close(); }
});

test("READY-10 readyAtMs latches at the confirmed eligible timestamp rather than after CPU confirmation delay", async () => {
  const checked = Promise.withResolvers<boolean>();
  const { window, advance, paintAndLoad } = harness({}, () => checked.promise);
  paintAndLoad();
  window.domState(true, false);
  advance(2000);
  window.domState(false, false);
  assert.equal(window.readyAtMs, undefined);
  advance(2160);
  window.visualChange();
  checked.resolve(true);
  await Promise.resolve();
  assert.equal(window.readyAtMs, 2000, "Confirmed readiness must latch when all gates became eligible, not 160ms later.");
  advance(2660);
  assert.equal(await window.settled, "QUIET");
  assert.equal(window.limitMs, 2660);
});

test("READY-11 an active render loop with bounded tasks and paints falls back after 3s without bypassing frozen JS hangs", async () => {
  const webgl = harness();
  webgl.paintAndLoad();
  webgl.window.domState(true, false);
  webgl.advance(3950);
  webgl.window.longTask(timestampMs(3950), timestampMs(180));
  webgl.advance(4000);
  webgl.window.domState(false, false);
  assert.equal(webgl.window.readyAtMs, undefined);
  for (let t = 4200; t <= 7200; t += 200) {
    webgl.advance(t);
    if (t === 4600 || t === 5600) webgl.window.request(`clip-${t}.bin.gz`, "scene");
    if (t === 5000 || t === 6000) webgl.window.request(`clip-${t - 400}.bin.gz`, "ignore");
    webgl.window.longTask(timestampMs(t), timestampMs(180));
    webgl.window.visualChange();
  }
  assert.equal(webgl.window.readyAtMs, 7000);
  webgl.moveThrough(10_000);
  assert.equal(await webgl.window.settled, "READY_WINDOW");
  assert.equal(webgl.window.limitMs, 10_000);

  const frozen = harness({ timeoutMs: 8000 });
  frozen.paintAndLoad();
  for (let t = 400; t <= 7600; t += 400) {
    frozen.advance(t);
    frozen.window.longTask(timestampMs(t), timestampMs(350));
  }
  assert.equal(frozen.window.readyAtMs, undefined, "Long tasks without visual frame progress must not bypass CPU quiet.");
  frozen.advance(8000);
  assert.equal(await frozen.window.settled, "HARD_TIMEOUT");

  const hugeTask = harness({ quietMs: 2000, timeoutMs: 12_000 });
  hugeTask.paintAndLoad();
  for (let t = 1850; t <= 11_350; t += 1900) {
    hugeTask.advance(t);
    hugeTask.window.longTask(timestampMs(t), timestampMs(1850));
    hugeTask.window.visualChange();
  }
  assert.equal(hugeTask.window.readyAtMs, undefined, "Multi-second blocking tasks must not count as a render loop.");
  hugeTask.advance(12_000);
  assert.equal(await hugeTask.window.settled, "HARD_TIMEOUT");
});
