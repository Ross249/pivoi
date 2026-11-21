import assert from "node:assert/strict";
import { test } from "node:test";
import { captureOptionsSchema, timestampMs, type Clock } from "@peek/contracts";
import { captureWindow } from "../../packages/02-driver-cdp/src/capture-window.ts";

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
