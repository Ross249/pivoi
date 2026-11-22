import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { captureOptionsSchema, cssSelector, timestampMs, type Clock } from "@peek/contracts";
import { captureWindow } from "../../packages/02-driver-cdp/src/capture-window.ts";
import { loadingProbeSource } from "../../packages/02-driver-cdp/src/loading-probe.ts";

function harness(extra: Record<string, unknown> = {}) {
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
    quietMs: 500, timeoutMs: 8000, adaptiveTimeout: true, ...extra,
  });
  const window = captureWindow(clock, clock.now(), options, new AbortController().signal);
  window.navigationCommitted();
  return { window, advance };
}

test("LOAD-1 a static overlay or pending scene asset holds quiet, then motion cannot postpone ready + 3s", async () => {
  const { window, advance } = harness();
  window.domState(true, false);
  window.sceneRequest("world", true);
  advance(8500);
  window.domState(false, false);
  advance(9000);
  window.sceneRequest("world", false);
  for (let ms = 9100; ms <= 12_000; ms += 100) { advance(ms); window.activity(); }
  assert.equal(window.readyAtMs, 9000);
  assert.equal(await window.settled, "READY_WINDOW");
});

test("LOAD-2 cap at 60s from cold start, and respect even an explicit 8000ms deadline inside the ready window", async () => {
  const slow = harness();
  slow.window.sceneRequest("scene", true);
  slow.advance(60_000);
  assert.equal(await slow.window.settled, "HARD_TIMEOUT");
  assert.equal(slow.window.readyAtMs, undefined);
  const explicit = harness({ adaptiveTimeout: false });
  explicit.window.domState(true, false);
  explicit.advance(7900);
  explicit.window.domState(false, false);
  explicit.advance(8000);
  assert.equal(await explicit.window.settled, "HARD_TIMEOUT");
  const tail = harness();
  tail.window.domState(true, false);
  tail.advance(7900);
  tail.window.domState(false, false);
  tail.advance(10_900);
  assert.equal(await tail.window.settled, "READY_WINDOW");
});

test("LOAD-3 ordinary pages settle at quiet; motion alone cannot buy a longer deadline", async () => {
  const normal = harness();
  normal.window.domState(false, false);
  normal.advance(500);
  assert.equal(await normal.window.settled, "QUIET");
  const moving = harness();
  for (let ms = 100; ms <= 8000; ms += 100) { moving.advance(ms); moving.window.activity(); }
  assert.equal(await moving.window.settled, "HARD_TIMEOUT");
});

test("LOAD-5 a second loader or scene chunk prevents sealing a transient ready state", async () => {
  const { window, advance } = harness();
  window.sceneRequest("decoder", true);
  advance(300);
  window.sceneRequest("decoder", false);
  advance(800);
  window.domState(true, false);
  advance(9000);
  assert.equal(window.readyAtMs, undefined);
  window.domState(false, false);
  advance(12_000);
  assert.equal(await window.settled, "READY_WINDOW");
});

test("LOAD-6 delayed CDP delivery cannot relabel a rendered scene as loading or lengthen the tail", async () => {
  const { window, advance } = harness();
  window.domState(true, false);
  advance(5600);
  window.domState(false, false, timestampMs(5500));
  assert.equal(window.readyAtMs, 5500);
  advance(8500);
  assert.equal(await window.settled, "READY_WINDOW");
});

test("LOAD-4 manual selectors are authoritative, late hidden targets must appear, redirects discard old readiness", async () => {
  const hidden = harness({ wait: { state: "hidden", selector: ".veil" } });
  hidden.window.domState(false, false);
  hidden.advance(2000);
  assert.equal(hidden.window.readyAtMs, undefined);
  hidden.window.domState(false, true);
  hidden.advance(2400);
  hidden.window.domState(true, false);
  hidden.advance(5400);
  assert.equal(hidden.window.readyAtMs, 2400);
  assert.equal(await hidden.window.settled, "READY_WINDOW");

  const visible = harness({ wait: { state: "visible", selector: "#hud" } });
  visible.window.domState(true, true);
  visible.advance(2000);
  visible.window.resetDocument();
  visible.advance(4000);
  assert.equal(visible.window.readyAtMs, undefined);
  visible.window.domState(false, true);
  visible.advance(7000);
  assert.equal(await visible.window.settled, "READY_WINDOW");
});

test("LOAD-7 manual visibility follows all matches; inline progress and offscreen splash do not count as overlays", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const source = loadingProbeSource({ state: "hidden", selector: cssSelector(".veil") });
    await page.addInitScript(`window.peekCaptureRecord = payload => { window.observation = JSON.parse(payload); }; ${source}`);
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

test("LOAD-8 manual --wait-hidden and --wait-for extend the implicit 8s deadline to 60s without breaking explicit --timeout", async () => {
  const hidden = harness({ wait: { state: "hidden", selector: ".boot-veil" } });
  hidden.advance(2000);
  hidden.window.domState(false, true);
  hidden.advance(8000);
  assert.equal(hidden.window.limitMs, 60_000, "Implicit deadline must extend while waiting for --wait-hidden.");
  hidden.advance(10_000);
  hidden.window.domState(false, false);
  hidden.advance(13_000);
  assert.equal(hidden.window.readyAtMs, 10_000);
  assert.equal(await hidden.window.settled, "READY_WINDOW");

  const visible = harness({ wait: { state: "visible", selector: "#game-hud" } });
  visible.advance(8000);
  assert.equal(visible.window.limitMs, 60_000, "Implicit deadline must extend while waiting for --wait-for.");
  visible.advance(10_000);
  visible.window.domState(false, true);
  visible.advance(13_000);
  assert.equal(visible.window.readyAtMs, 10_000);
  assert.equal(await visible.window.settled, "READY_WINDOW");

  const bounded = harness({ adaptiveTimeout: false, wait: { state: "visible", selector: "#game-hud" } });
  bounded.advance(8000);
  assert.equal(await bounded.window.settled, "HARD_TIMEOUT");
});

test("LOAD-9 classless full-viewport fixed loading overlays are detected without matching prose, headers or non-loading modals", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const source = loadingProbeSource(undefined);
    await page.addInitScript(`window.peekCaptureRecord = payload => { window.observation = JSON.parse(payload); }; ${source}`);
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
