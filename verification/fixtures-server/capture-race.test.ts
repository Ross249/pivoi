import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import type { CDPSession } from "playwright-core";
import { captureOptionsSchema, timestampMs, viewportSchema, type CaptureNotification, type Clock } from "@peek/contracts";
import { CaptureProtocol } from "@peek/orchestrator";
import { classifyRequestCriticality, waitForCdpQuietWindow } from "../../packages/02-driver-cdp/src/barriers.ts";
import { createCaptureDriver, createClock } from "../../packages/02-driver-cdp/src/index.ts";
import { Screencast } from "../../packages/02-driver-cdp/src/screencast.ts";

test("F09 an older screencast DOM response cannot commit after a newer screenshot", async () => {
  const late = Promise.withResolvers<{ strings: string[]; documents: never[] }>();
  const snapshot = { strings: [], documents: [] };
  let now = 10, calls = 0;
  const clock: Clock = { now: () => timestampMs(now), after: () => () => {} };
  const session = {
    async send(command: string) {
      if (command === "Page.captureScreenshot") return { data: "Ag==" };
      if (command === "DOMSnapshot.captureSnapshot") return calls++ === 0 ? late.promise : snapshot;
      return {};
    },
  } as unknown as CDPSession;
  const events: CaptureNotification[] = [];
  const screen = new Screencast(session, "main", viewportSchema.parse({ width: 800, height: 600 }),
    clock, timestampMs(0), timestampMs(1000), new AbortController().signal, note => events.push(note), () => {}, () => {});
  screen.receive({ data: "AQ==", metadata: { timestamp: 1.01 }, sessionId: 1 });
  now = 30;
  await screen.seal(timestampMs(25), true);
  late.resolve(snapshot);
  await screen.stop();
  const stamps = events.flatMap(event => event.action === "frame" ? [event.frame.timestampMs] : []);
  assert.deepEqual(stamps, [30], "The late frame must be discarded at commit time.");
});

test("CDP-1 mid-capture redirect drops superseded document frames and resets pixel dedup cleanly", async () => {
  const snapshot = { strings: [], documents: [] };
  let now = 5;
  const clock: Clock = { now: () => timestampMs(now), after: () => () => {} };
  const session = {
    async send(command: string) {
      if (command === "Page.captureScreenshot") return { data: "AA==" };
      if (command === "DOMSnapshot.captureSnapshot") return snapshot;
      return {};
    },
  } as unknown as CDPSession;
  const protocol = new CaptureProtocol();
  protocol.record("begin", timestampMs(0));
  const screen = new Screencast(
    session, "main", viewportSchema.parse({ width: 800, height: 600 }),
    clock, timestampMs(0), timestampMs(1000), new AbortController().signal,
    note => {
      if (note.action === "drain") protocol.record("drain", timestampMs(now));
      else protocol.record(note.action, timestampMs(now), note.frame);
    },
    () => {},
    () => {},
  );
  await screen.seal(timestampMs(0), false);
  now = 40;
  screen.receive({ data: "AQ==", metadata: { timestamp: 1.04 }, sessionId: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(screen.frames.length, 2);
  now = 90;
  screen.navigate(true);
  assert.equal(screen.frames.length, 1, "Superseded document frames must be dropped on redirect.");
  now = 140;
  screen.receive({ data: "AQ==", metadata: { timestamp: 1.14 }, sessionId: 2 });
  await screen.stop();
  assert.equal(screen.frames.length, 2, "Post-redirect document must record even if pixel payload matches prior doc.");
  protocol.record("drain", timestampMs(150));
  protocol.record("score", timestampMs(160));
  for (const [index, frame] of screen.frames.entries()) {
    protocol.record("request", timestampMs(170 + index * 20), frame.id);
    protocol.record("resolve", timestampMs(180 + index * 20), frame.id);
  }
  protocol.record("complete", timestampMs(220));
  assert.deepEqual(CaptureProtocol.validate(protocol.trace), { ok: true, value: "DONE" });
});

test("CDP-2 waitForCdpQuietWindow waits for commit, inflight requests, activity resets and aborts cleanly", async () => {
  let now = 0;
  const scheduled: { at: number; fn: () => void; cancelled: boolean }[] = [];
  const clock: Clock = {
    now: () => timestampMs(now),
    after(duration, fn) {
      const item = { at: now + duration, fn, cancelled: false };
      scheduled.push(item);
      return () => { item.cancelled = true; };
    },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const item of scheduled) {
      if (!item.cancelled && item.at <= now) {
        item.cancelled = true;
        item.fn();
      }
    }
  };
  const controller = new AbortController();
  const barrier = waitForCdpQuietWindow(clock, timestampMs(500), controller.signal);
  let resolved: boolean | undefined;
  void barrier.settled.then(value => { resolved = value; });
  advance(1000);
  await Promise.resolve();
  assert.equal(resolved, undefined, "Quiet window must not start before navigation commits.");
  barrier.requestStarted("req-1");
  barrier.navigationCommitted();
  advance(1000);
  await Promise.resolve();
  assert.equal(resolved, undefined, "Quiet window must not settle while requests remain inflight.");
  barrier.requestFinished("req-1");
  advance(400);
  barrier.activity();
  advance(400);
  await Promise.resolve();
  assert.equal(resolved, undefined, "Activity must reset the quiet window timer.");
  advance(100);
  assert.equal(await barrier.settled, true);

  const aborting = new AbortController();
  const aborted = waitForCdpQuietWindow(clock, timestampMs(500), aborting.signal);
  aborting.abort("hard timeout");
  assert.equal(await aborted.settled, false);
});

test("CDP-3 pre-navigation screencast frames are acknowledged without stalling first-paint DOM alignment", async () => {
  let now = 25;
  let domCalls = 0;
  const acked: number[] = [];
  const clock: Clock = { now: () => timestampMs(now), after: () => () => {} };
  const paintedSnapshot = {
    strings: ["", "main", "H1", "id", "hero-title", "Still here", "rgb(0, 0, 0)", "rgb(255, 255, 255)", "18px", "block", "visible", "1", "static", "auto"],
    documents: [{
      frameId: 1,
      nodes: {
        parentIndex: [-1, 0],
        nodeType: [1, 3],
        nodeName: [2, 0],
        nodeValue: [0, 5],
        attributes: [[3, 4], []],
      },
      layout: {
        nodeIndex: [0],
        bounds: [[40, 40, 300, 60]],
        styles: [[6, 7, 8, 9, 10, 11, 12, 13]],
      },
    }],
  };
  const session = {
    async send(command: string, params?: { sessionId?: number }) {
      if (command === "Page.screencastFrameAck" && params?.sessionId !== undefined) {
        acked.push(params.sessionId);
        return {};
      }
      if (command === "Page.captureScreenshot") {
        now += 6;
        return { data: "AA==" };
      }
      if (command === "DOMSnapshot.captureSnapshot") {
        domCalls++;
        now += 8;
        return domCalls === 1 ? { strings: [], documents: [] } : paintedSnapshot;
      }
      return {};
    },
  } as unknown as CDPSession;
  const protocol = new CaptureProtocol();
  protocol.record("begin", timestampMs(0));
  const screen = new Screencast(
    session, "main", viewportSchema.parse({ width: 800, height: 600 }),
    clock, timestampMs(0), timestampMs(1000), new AbortController().signal,
    note => {
      if (note.action === "drain") protocol.record("drain", timestampMs(now));
      else protocol.record(note.action, timestampMs(now), note.frame);
    },
    () => {},
    () => {},
  );
  await screen.seal(timestampMs(0), false);
  now = 55;
  screen.receive({ data: "AQ==", metadata: { timestamp: 1.055 }, sessionId: 1 }, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(acked, [1], "Pre-navigation screencast frames must still be acknowledged.");
  assert.equal(domCalls, 1, "Pre-navigation blank screencast frames must not queue blocking DOM snapshots.");
  assert.equal(screen.frames.length, 1);

  screen.navigate(false);
  now = 110;
  screen.receive({ data: "Ag==", metadata: { timestamp: 1.11 }, sessionId: 2 }, true);
  await new Promise(resolve => setImmediate(resolve));
  await screen.stop();
  assert.deepEqual(acked, [1, 2]);
  assert.equal(screen.frames.length, 2);
  assert.equal(screen.frames[1]?.staleDom, false);
  assert.ok((screen.frames[1]?.dom?.nodes.length ?? 0) >= 1, "First painted frame must retain aligned DOM.");
  protocol.record("drain", timestampMs(now + 10));
  protocol.record("score", timestampMs(now + 20));
  for (const [index, frame] of screen.frames.entries()) {
    protocol.record("request", timestampMs(now + 30 + index * 10), frame.id);
    protocol.record("resolve", timestampMs(now + 35 + index * 10), frame.id);
  }
  protocol.record("complete", timestampMs(now + 100));
  assert.deepEqual(CaptureProtocol.validate(protocol.trace), { ok: true, value: "DONE" });
});

test("CDP-4 seal anchors timestamp after PNG encode so slow screenshot encoding does not inflate DOM skew", async () => {
  let now = 1000;
  const clock: Clock = { now: () => timestampMs(now), after: () => () => {} };
  const session = {
    async send(command: string) {
      if (command === "Page.captureScreenshot") {
        now += 90;
        return { data: "Aw==" };
      }
      if (command === "DOMSnapshot.captureSnapshot") {
        now += 15;
        return { strings: [], documents: [] };
      }
      return {};
    },
  } as unknown as CDPSession;
  const screen = new Screencast(
    session, "main", viewportSchema.parse({ width: 800, height: 600 }),
    clock, timestampMs(0), timestampMs(1000), new AbortController().signal,
    () => {}, () => {}, () => {},
  );
  await screen.seal(timestampMs(990), true);
  assert.equal(screen.frames.length, 1);
  assert.equal(screen.frames[0]?.staleDom, false, "90ms PNG encode + 15ms DOMSnapshot must have 15ms skew, not 60ms.");
  assert.equal(screen.frames[0]?.domSkewMs, 15);
});

test("CDP-5 waitForCdpQuietWindow settles via visual-idle backstop when only background XHR/Fetch remain inflight", async () => {
  let now = 0;
  const scheduled: { at: number; fn: () => void; cancelled: boolean }[] = [];
  const clock: Clock = {
    now: () => timestampMs(now),
    after(duration, fn) {
      const item = { at: now + duration, fn, cancelled: false };
      scheduled.push(item);
      return () => { item.cancelled = true; };
    },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const item of scheduled) {
      if (!item.cancelled && item.at <= now) {
        item.cancelled = true;
        item.fn();
      }
    }
  };
  const barrier = waitForCdpQuietWindow(clock, timestampMs(500), new AbortController().signal);
  let resolved: boolean | undefined;
  void barrier.settled.then(value => { resolved = value; });
  barrier.navigationCommitted();
  barrier.requestStarted("ad-1", false);
  advance(500);
  await Promise.resolve();
  assert.equal(resolved, undefined, "Background fetch must get a grace window beyond quietMs.");
  barrier.requestStarted("ad-2", false);
  advance(500);
  await Promise.resolve();
  assert.equal(resolved, true, "Continuous background beacons must settle at 2x quietMs without visual activity.");

  const blocking = waitForCdpQuietWindow(clock, timestampMs(500), new AbortController().signal);
  let blocked: boolean | undefined;
  void blocking.settled.then(value => { blocked = value; });
  blocking.navigationCommitted();
  blocking.requestStarted("script-1", true);
  advance(2000);
  await Promise.resolve();
  assert.equal(blocked, undefined, "Critical render requests must still block quiet settlement.");
});

test("CDP-6 Screencast allows 250ms DOMSnapshot CDP timeout while preserving strict 50ms alignment bound", async () => {
  let now = 1000;
  let capturedTimeout: number | undefined;
  const degradations: string[] = [];
  const clock: Clock = { now: () => timestampMs(now), after: () => () => {} };
  const session = {
    async send(command: string, _params?: unknown, options?: { timeout?: number }) {
      if (command === "Page.captureScreenshot") {
        now += 10;
        return { data: "BA==" };
      }
      if (command === "DOMSnapshot.captureSnapshot") {
        capturedTimeout = options?.timeout;
        if ((options?.timeout ?? 0) < 140) throw new Error("CDP timeout 100ms exceeded");
        now += 140;
        return { strings: [], documents: [] };
      }
      return {};
    },
  } as unknown as CDPSession;
  const screen = new Screencast(
    session, "main", viewportSchema.parse({ width: 800, height: 600 }),
    clock, timestampMs(0), timestampMs(1000), new AbortController().signal,
    () => {},
    code => { degradations.push(code); },
    () => {},
  );
  await screen.seal(timestampMs(990), true);
  assert.equal(capturedTimeout, 250);
  assert.equal(screen.frames.length, 1);
  assert.equal(screen.frames[0]?.staleDom, true, "140ms DOM skew must remain stale under the 50ms alignment bound.");
  assert.equal(screen.frames[0]?.domSkewMs, 140);
  assert.deepEqual(degradations, ["DOM_SNAPSHOT_STALE"]);
});

test("CDP-7 final seal retries once on cold stale DOMSnapshot while preserving strict 50ms bound", async () => {
  let now = 1000;
  let shots = 0, doms = 0;
  const degradations: string[] = [];
  const clock: Clock = { now: () => timestampMs(now), after: () => () => {} };
  const session = {
    async send(command: string) {
      if (command === "Page.captureScreenshot") {
        shots++;
        now += 15;
        return { data: `BQ${shots}=` };
      }
      if (command === "DOMSnapshot.captureSnapshot") {
        doms++;
        now += doms === 1 ? 65 : 30;
        return { strings: [], documents: [] };
      }
      return {};
    },
  } as unknown as CDPSession;
  const screen = new Screencast(
    session, "main", viewportSchema.parse({ width: 800, height: 600 }),
    clock, timestampMs(0), timestampMs(1000), new AbortController().signal,
    () => {},
    code => { degradations.push(code); },
    () => {},
  );
  await screen.seal(timestampMs(990), true, true);
  assert.equal(shots, 2, "Warm-cache retry must capture a fresh screenshot with the retry DOMSnapshot.");
  assert.equal(doms, 2);
  assert.equal(screen.frames.length, 1);
  assert.equal(screen.frames[0]?.staleDom, false);
  assert.equal(screen.frames[0]?.domSkewMs, 30);
  assert.deepEqual(degradations, []);

  let slowNow = 1000;
  const slowDegradations: string[] = [];
  const slowSession = {
    async send(command: string) {
      if (command === "Page.captureScreenshot") { slowNow += 10; return { data: "Bg==" }; }
      if (command === "DOMSnapshot.captureSnapshot") { slowNow += 65; return { strings: [], documents: [] }; }
      return {};
    },
  } as unknown as CDPSession;
  const slowScreen = new Screencast(
    slowSession, "main", viewportSchema.parse({ width: 800, height: 600 }),
    { now: () => timestampMs(slowNow), after: () => () => {} }, timestampMs(0), timestampMs(1000),
    new AbortController().signal, () => {}, code => { slowDegradations.push(code); }, () => {},
  );
  await slowScreen.seal(timestampMs(990), true, true);
  assert.equal(slowScreen.frames.length, 1);
  assert.equal(slowScreen.frames[0]?.staleDom, true);
  assert.equal(slowScreen.frames[0]?.domSkewMs, 65);
  assert.deepEqual(slowDegradations, ["DOM_SNAPSHOT_STALE"]);
});

test("CDP-8 classifyRequestCriticality keeps stylesheets, fonts and same-origin scripts critical while bounding third-party scripts", () => {
  assert.equal(classifyRequestCriticality("Document", "https://docs.python.org/3/", "https://docs.python.org"), "critical");
  assert.equal(classifyRequestCriticality("Stylesheet", "https://cdn.example.net/site.css", "https://docs.python.org"), "critical");
  assert.equal(classifyRequestCriticality("Font", "https://cdn.example.net/font.woff2", "https://docs.python.org"), "critical");
  assert.equal(classifyRequestCriticality("Script", "https://docs.python.org/3/_static/app.js", "https://docs.python.org"), "critical");
  assert.equal(classifyRequestCriticality("Image", "https://docs.python.org/3/_static/logo.png", "https://docs.python.org"), "critical");
  assert.equal(classifyRequestCriticality("Script", "https://analytics.python.org/js/script.js", "https://docs.python.org"), "background");
  assert.equal(classifyRequestCriticality("Image", "https://tracker.example.net/pixel.gif", "https://docs.python.org"), "background");
  assert.equal(classifyRequestCriticality("Fetch", "https://docs.python.org/api/status", "https://docs.python.org"), "background");
  assert.equal(classifyRequestCriticality("Ping", "https://analytics.python.org/beacon", "https://docs.python.org"), "ignore");
  assert.equal(classifyRequestCriticality("WebSocket", "wss://docs.python.org/ws", "https://docs.python.org"), "ignore");
});

test("CDP-10 slow captures accept 120s and only same-origin binary Fetch/XHR blocks quiet", () => {
  const url = "https://game.test";
  const profile = { url, viewport: { width: 800, height: 600 }, quietMs: 500, throttle: "none" };
  assert.ok(captureOptionsSchema.safeParse({ ...profile, timeoutMs: 120_000 }).success);
  assert.equal(captureOptionsSchema.safeParse({ ...profile, timeoutMs: 120_001 }).success, false);
  for (const type of ["Fetch", "XHR"]) {
    for (const ext of ["glb", "gltf", "BIN", "wasm", "ktx2", "hdr", "exr", "drc", "basis", "f32", "gz"]) {
      assert.equal(classifyRequestCriticality(type, `${url}/scene.${ext}?v=2#part`, url), "critical");
      assert.equal(classifyRequestCriticality(type, `https://cdn.game.test/scene.${ext}`, url), "background");
    }
    for (const path of ["/api?file=scene.glb", "/a.bin/info", "/sprite.png", "/stats"]) {
      assert.equal(classifyRequestCriticality(type, url + path, url), "background");
    }
  }
});

test("CDP-11 a long animated loader preserves blank, first paint, middle and last, with 10+ real scene frames", async () => {
  let now = 10;
  const clock: Clock = { now: () => timestampMs(now), after: () => () => {} };
  const timing = { tracking: true, readyAtMs: undefined as ReturnType<typeof timestampMs> | undefined, limitMs: timestampMs(60_000) };
  const session = {
    async send(method: string) {
      return method === "Page.captureScreenshot" ? { data: Buffer.from(String(now)).toString("base64") }
        : { strings: [], documents: [] };
    },
  } as unknown as CDPSession;
  const protocol = new CaptureProtocol();
  protocol.record("begin", clock.now());
  const screen = new Screencast(session, "main", viewportSchema.parse({ width: 800, height: 600 }),
    clock, timestampMs(0), timestampMs(0), new AbortController().signal,
    note => { if (note.action !== "drain") protocol.record(note.action, clock.now(), note.frame); },
    () => {}, () => {}, timing);
  await screen.seal(timestampMs(0), true);
  screen.firstPaint(timestampMs(200));
  for (now = 100; now <= 12_000; now += 100) {
    if (now === 9100) timing.readyAtMs = timestampMs(9050);
    await screen.seal(timestampMs(0), true);
  }
  const loading = screen.frames.filter(frame => frame.phase === "loading").map(frame => Number(frame.timestampMs));
  assert.equal(loading[0], 10);
  assert.ok(loading.includes(200) && loading.includes(9000));
  assert.ok(loading.some(ms => ms >= 3200 && ms <= 5800));
  assert.ok(loading.length <= 5);
  const ready = screen.frames.filter(frame => frame.phase === "ready");
  assert.ok(ready.length >= 10 && ready[0]?.timestampMs === 9100 && ready.at(-1)?.timestampMs === 12_000);
  assert.deepEqual([...protocol.retained], screen.frames.map(frame => frame.id));
});

test("CDP-12 draining keeps the last real pre-cutoff scene frame even when DOM alignment is already impossible", async () => {
  let now = 100, snapshots = 0;
  const busy = Promise.withResolvers<{ strings: string[]; documents: never[] }>();
  const session = {
    async send(method: string) {
      if (method === "DOMSnapshot.captureSnapshot") { snapshots++; return busy.promise; }
      return {};
    },
  } as unknown as CDPSession;
  const clock: Clock = { now: () => timestampMs(now), after: () => () => {} };
  const screen = new Screencast(session, "main", viewportSchema.parse({ width: 800, height: 600 }),
    clock, timestampMs(0), timestampMs(0), new AbortController().signal, () => {}, () => {}, () => {});
  screen.receive({ data: "AQ==", metadata: { timestamp: 0.1 }, sessionId: 1 });
  now = 160;
  screen.receive({ data: "Ag==", metadata: { timestamp: 0.16 }, sessionId: 2 });
  const drain = screen.stop(timestampMs(170));
  now = 280;
  busy.resolve({ strings: [], documents: [] });
  await drain;
  assert.deepEqual(screen.frames.map(f => f.timestampMs), [100, 160]);
  assert.equal(screen.frames.at(-1)?.staleDom, true);
  assert.equal(snapshots, 1, "Do not request a DOM snapshot that already misses the 50ms alignment bound.");
});

test("CDP-9 Screencast seal grants 2500ms captureScreenshot timeout for slow WebGL/hero compositors", async () => {
  let now = 8000;
  let shotTimeout: number | undefined;
  const clock: Clock = { now: () => timestampMs(now), after: () => () => {} };
  const session = {
    async send(command: string, _params?: unknown, options?: { timeout?: number }) {
      if (command === "Page.captureScreenshot") {
        shotTimeout = options?.timeout;
        if ((options?.timeout ?? 0) < 1500) throw new Error("cdpSession.send: Timeout 1000ms exceeded.");
        now += 1400;
        return { data: "Bw==" };
      }
      if (command === "DOMSnapshot.captureSnapshot") {
        now += 12;
        return { strings: [], documents: [] };
      }
      return {};
    },
  } as unknown as CDPSession;
  const screen = new Screencast(
    session, "main", viewportSchema.parse({ width: 1440, height: 900 }),
    clock, timestampMs(0), timestampMs(1000), new AbortController().signal,
    () => {}, () => {}, () => {},
  );
  await screen.seal(timestampMs(8000), true, true);
  assert.equal(shotTimeout, 2500);
  assert.equal(screen.frames.length, 1);
  assert.equal(screen.frames[0]?.staleDom, false);
  assert.equal(screen.frames[0]?.domSkewMs, 12);
});

test("CDP-13 Screencast.seal commits a required final frame at limitMs while rejecting late screencast frames", async () => {
  let now = 60_000;
  const clock: Clock = { now: () => timestampMs(now), after: () => () => {} };
  const timing = { tracking: true, readyAtMs: timestampMs(57_000), limitMs: timestampMs(60_000) };
  const session = {
    async send(command: string) {
      if (command === "Page.captureScreenshot") { now += 10; return { data: "Bw==" }; }
      if (command === "DOMSnapshot.captureSnapshot") { now += 8; return { strings: [], documents: [] }; }
      return {};
    },
  } as unknown as CDPSession;
  const screen = new Screencast(
    session, "main", viewportSchema.parse({ width: 800, height: 600 }),
    clock, timestampMs(0), timestampMs(0), new AbortController().signal,
    () => {}, () => {}, () => {}, timing,
  );
  now = 60_005;
  screen.receive({ data: "AQ==", metadata: { timestamp: 60.005 }, sessionId: 1 });
  await screen.stop(timestampMs(60_000));
  assert.equal(screen.frames.length, 0, "Late screencast frames past limitMs must still be rejected.");
  await screen.seal(timestampMs(60_000), true, true);
  assert.equal(screen.frames.length, 1, "Explicit post-cutoff seal must commit even at limitMs.");
  assert.equal(screen.frames[0]?.phase, "ready");
  assert.equal(screen.frames[0]?.staleDom, false);
});

test("CDP-14 HARD_TIMEOUT still seals an aligned final frame when every screencast frame missed the 50ms DOM bound", async () => {
  const pending: Array<() => void> = [];
  const server = createServer((req, res) => {
    if (req.url === "/hang.png") {
      res.writeHead(200, { "content-type": "image/png" });
      pending.push(() => res.end());
      return;
    }
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><head><script>
        const ch = new MessageChannel();
        let n = 0;
        function block() {
          const start = performance.now();
          while (performance.now() - start < 100) {}
          if (performance.now() < 640) {
            const h1 = document.getElementById("late-hero");
            if (h1) h1.textContent = "Busy frame " + (++n);
            ch.port2.postMessage(null);
          }
        }
        ch.port1.onmessage = block;
        block();
      </script></head><body style="margin:0;background:#123456;color:#fff"><h1 id="late-hero">Busy frame 0</h1><img src="/hang.png"></body>`);
    }, 80);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const driver = createCaptureDriver(createClock());
    const options = captureOptionsSchema.parse({
      url: `http://127.0.0.1:${address.port}/`,
      viewport: { width: 800, height: 600 },
      throttle: "none",
      quietMs: 250,
      timeoutMs: 650,
    });
    const captured = await driver.capture(options, new AbortController().signal, () => {});
    assert.equal(captured.ok, true, captured.ok ? "" : captured.error.message);
    assert.equal(captured.value.endedBy, "HARD_TIMEOUT");
    assert.ok(captured.value.frames.length >= 3, `Expected stale screencast + sealed frame, got ${captured.value.frames.length}`);
    assert.ok(captured.value.frames.slice(1, -1).every(frame => frame.staleDom),
      "Expected all pre-cutoff screencast frames during the busy loop to miss the 50ms DOM bound.");
    const sealed = captured.value.frames.at(-1)!;
    assert.ok(sealed.timestampMs > captured.value.ttiMs, "Expected a post-cutoff sealed frame on HARD_TIMEOUT.");
    assert.equal(sealed.staleDom, false);
    assert.ok(sealed.dom?.nodes.some(node => node.selector === "#late-hero"),
      "Expected aligned DOM from the sealed final frame on HARD_TIMEOUT.");
  } finally {
    for (const end of pending) end();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
