import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import fc from "fast-check";
import type { CDPSession } from "playwright-core";
import sharp from "sharp";
import { captureOptionsSchema, timestampMs, viewportSchema, type CaptureNotification, type Clock } from "@pivoi/contracts";
import { createFrameComparator } from "@pivoi/engine-saliency";
import { CaptureProtocol } from "@pivoi/orchestrator";
import { classifyRequest, isDevServerBackgroundRequest, networkQuiet, type RequestKind } from "../../packages/02-driver-cdp/src/barriers.ts";
import { createCaptureDriver, createClock } from "../../packages/02-driver-cdp/src/index.ts";
import { Screencast } from "../../packages/02-driver-cdp/src/screencast.ts";

async function captureHtml(html: string, limits: { quietMs: number; maxWaitForFcpMs?: number }) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" }).end(html);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const options = captureOptionsSchema.parse({
      url: `http://127.0.0.1:${address.port}/`, viewport: { width: 800, height: 600 }, throttle: "none", timeoutMs: 3500, ...limits,
    });
    const result = await createCaptureDriver(createClock()).capture(options, new AbortController().signal, () => {});
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    return result.value;
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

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

test("CDP-2 a document replacement clears old requests but keeps requests already started by its loader", () => {
  const gate = networkQuiet();
  gate.request("old.glb", "scene", "old", timestampMs(10));
  gate.request("new.wasm", "scene", "new", timestampMs(20));
  gate.reset("new", timestampMs(30));
  assert.equal(gate.scenes, 1);
  assert.equal(gate.quietSince, undefined);
  gate.request("old.glb", "ignore", "", timestampMs(40));
  assert.equal(gate.scenes, 1);
  gate.request("new.wasm", "ignore", "", timestampMs(50));
  assert.equal(gate.quietSince, 50);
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

test("CDP-5 randomized request churn and redirect reuse preserve the current quiet windows", () => {
  const action = fc.record({ id: fc.constantFrom("a", "b", "c", "d"),
    kind: fc.constantFrom<RequestKind>("request", "load", "scene", "ignore") });
  fc.assert(fc.property(fc.array(action, { maxLength: 50 }), actions => {
    const gate = networkQuiet();
    const active = new Map<string, RequestKind>();
    let quietSince: number | undefined = 0, fallbackSince: number | undefined = 0, streamQuietSince: number | undefined = 0;
    for (const [index, { id, kind }] of actions.entries()) {
      const at = index + 1;
      gate.request(id, kind, "main", timestampMs(at));
      if (kind === "ignore") active.delete(id);
      else active.set(id, kind);
      const scenes = [...active.values()].filter(value => value === "scene").length;
      const hasLoad = [...active.values()].includes("load");
      quietSince = active.size <= 2 && !scenes ? quietSince ?? at : undefined;
      fallbackSince = quietSince !== undefined && !hasLoad ? fallbackSince ?? at : undefined;
      streamQuietSince = active.size <= 2 && !hasLoad ? streamQuietSince ?? at : undefined;
      assert.equal(gate.scenes, scenes);
      assert.equal(gate.quietSince, quietSince);
      assert.equal(gate.fallbackSince, fallbackSince);
      assert.equal(gate.streamQuietSince, streamQuietSince);
    }
  }), { numRuns: 1000, seed: 20261123 });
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

test("CDP-8 network quiet counts CDN resources but excludes known analytics and non-download transports", () => {
  for (const type of ["Document", "Stylesheet", "Font", "Script"]) {
    assert.equal(classifyRequest(type, "https://cdn.example.net/resource"), "load");
  }
  for (const type of ["Image", "Fetch", "XHR", "EventSource", "Other"]) {
    assert.equal(classifyRequest(type, "https://cdn.example.net/resource"), "request");
  }
  assert.equal(classifyRequest("Script", "https://www.googletagmanager.com/gtag/js"), "ignore");
  assert.equal(classifyRequest("Image", "https://stats.g.doubleclick.net/pixel.gif"), "ignore");
  assert.equal(classifyRequest("Fetch", "https://api.example.org/google-analytics.com"), "request");
  assert.equal(classifyRequest("Fetch", "https://google-analytics.com.example.net/a"), "request");
  assert.equal(classifyRequest("Ping", "https://metrics.example.org/beacon"), "ignore");
  assert.equal(classifyRequest("WebSocket", "wss://game.test/ws"), "ignore");
  assert.equal(classifyRequest("Fetch", "blob:https://game.test/cache.data"), "ignore");
});

test("CDP-10 scene binaries block quiet by pathname across origins and CDP resource types", () => {
  const url = "https://game.test";
  const profile = { url, viewport: { width: 800, height: 600 }, quietMs: 500, throttle: "none" };
  assert.ok(captureOptionsSchema.safeParse({ ...profile, timeoutMs: 120_000 }).success);
  assert.equal(captureOptionsSchema.safeParse({ ...profile, timeoutMs: 120_001 }).success, false);
  for (const type of ["Fetch", "XHR", "Script", "Other", undefined]) {
    for (const ext of ["glb", "gltf", "BIN", "wasm", "ktx2", "hdr", "exr", "drc", "basis", "f32", "gz", "data"]) {
      assert.equal(classifyRequest(type, `${url}/scene.${ext}?v=2#part`), "scene");
      assert.equal(classifyRequest(type, `https://cdn.game.test/scene.${ext}`), "scene");
    }
  }
  for (const path of ["/api?file=scene.glb", "/a.bin/info", "/sprite.png", "/stats"]) {
    assert.equal(classifyRequest("Fetch", url + path), "request");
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
  assert.ok(loading.length <= 4);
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

test("CDP-15 a long main-thread task already running at the quiet deadline cannot be missed", async () => {
  const capture = await captureHtml(`<!doctype html><link rel="icon" href="data:,"><h1>Hero</h1><script>
    requestAnimationFrame(() => setTimeout(() => {
      const end = performance.now() + 650;
      while (performance.now() < end) {}
      document.querySelector("h1").textContent = "Hydrated hero";
    }, 120));
  </script>`, { quietMs: 300 });
  const longTask = capture.events.find(event => event.kind === "LONG_TASK" && event.durationMs >= 600);
  assert.ok(longTask?.kind === "LONG_TASK");
  assert.ok(capture.readyAtMs !== undefined && capture.readyAtMs >= longTask.timestampMs + longTask.durationMs + 290);
  assert.equal(capture.endedBy, "QUIET");
  assert.ok(capture.frames.some(frame => frame.dom?.nodes.some(node => node.label === "Hydrated hero")));
});

test("CDP-16 only genuinely non-white loaded pixels can substitute for a missing FCP", async () => {
  const limits = { quietMs: 200, maxWaitForFcpMs: 1200 };
  const colorPage = (color: string) => `<!doctype html><link rel="icon" href="data:,"><body style="background:${color}"></body>`;
  const colored = await captureHtml(colorPage("#291c5a"), limits);
  assert.equal(colored.endedBy, "QUIET");
  assert.ok(colored.readyAtMs !== undefined && colored.readyAtMs < limits.maxWaitForFcpMs);
  assert.ok(!colored.events.some(event => event.kind === "FIRST_PAINT"), "The fallback must not invent a native FCP event.");
  const blank = await captureHtml(colorPage("#fff"), limits);
  assert.equal(blank.endedBy, "HARD_TIMEOUT");
  assert.equal(blank.ttiMs, limits.maxWaitForFcpMs);
  assert.equal(blank.readyAtMs, undefined);
});

test("CDP-17 normal QUIET and non-loader tail captures keep cold-start frames until ready frames need the budget", async () => {
  const snapshot = { strings: [], documents: [] };
  const makeSession = (now: () => number) => ({
    async send(method: string) {
      return method === "Page.captureScreenshot"
        ? { data: Buffer.from(String(now())).toString("base64") }
        : snapshot;
    },
  }) as unknown as CDPSession;

  let quietNow = 10;
  const quietTiming = { tracking: false, hadLoader: false, readyAtMs: undefined as ReturnType<typeof timestampMs> | undefined, limitMs: timestampMs(60_000) };
  const quietScreen = new Screencast(makeSession(() => quietNow), "main", viewportSchema.parse({ width: 800, height: 600 }),
    { now: () => timestampMs(quietNow), after: () => () => {} }, timestampMs(0), timestampMs(0),
    new AbortController().signal, () => {}, () => {}, () => {}, quietTiming);
  for (quietNow = 10; quietNow <= 1000; quietNow += 100) await quietScreen.seal(timestampMs(0), true);
  quietTiming.readyAtMs = timestampMs(1500);
  await quietScreen.stop(timestampMs(1500));
  assert.equal(quietScreen.frames.length, 10, "A normal QUIET capture without a tail must not truncate its 10 cold-start frames to 4.");
  assert.ok(quietScreen.frames.every(frame => frame.phase === undefined));

  let noReadyNow = 10;
  const noReadyTiming = { tracking: false, hadLoader: false, readyAtMs: undefined as ReturnType<typeof timestampMs> | undefined, limitMs: timestampMs(60_000) };
  const noReadyScreen = new Screencast(makeSession(() => noReadyNow), "main", viewportSchema.parse({ width: 800, height: 600 }),
    { now: () => timestampMs(noReadyNow), after: () => () => {} }, timestampMs(0), timestampMs(0),
    new AbortController().signal, () => {}, () => {}, () => {}, noReadyTiming);
  for (noReadyNow = 10; noReadyNow <= 500; noReadyNow += 100) await noReadyScreen.seal(timestampMs(0), true);
  noReadyTiming.readyAtMs = timestampMs(700);
  noReadyTiming.tracking = true;
  await noReadyScreen.stop(timestampMs(1200));
  assert.equal(noReadyScreen.frames.length, 5);
  assert.ok(noReadyScreen.frames.every(frame => frame.phase === undefined),
    "A non-loader tail with zero post-ready frames must not label all cold-start frames as loading.");

  let tailNow = 10;
  const tailTiming = { tracking: false, hadLoader: false, readyAtMs: undefined as ReturnType<typeof timestampMs> | undefined, limitMs: timestampMs(60_000) };
  const tailScreen = new Screencast(makeSession(() => tailNow), "main", viewportSchema.parse({ width: 800, height: 600 }),
    { now: () => timestampMs(tailNow), after: () => () => {} }, timestampMs(0), timestampMs(0),
    new AbortController().signal, () => {}, () => {}, () => {}, tailTiming);
  for (tailNow = 10; tailNow <= 1000; tailNow += 100) await tailScreen.seal(timestampMs(0), true);
  tailTiming.readyAtMs = timestampMs(1050);
  tailTiming.tracking = true;
  tailNow = 1200;
  await tailScreen.seal(timestampMs(0), true);
  await tailScreen.stop(timestampMs(1700));
  assert.equal(tailScreen.frames.length, 11, "A non-loader tail with 1 ready frame must keep all 10 pre-ready frames inside the 15-frame budget.");
  assert.equal(tailScreen.frames.filter(frame => frame.phase === "loading").length, 10);
  assert.equal(tailScreen.frames.filter(frame => frame.phase === "ready").length, 1);

  for (tailNow = 1400; tailNow <= 4000; tailNow += 200) await tailScreen.seal(timestampMs(0), true);
  assert.equal(tailScreen.frames.length, 15);
  assert.equal(tailScreen.frames.filter(frame => frame.phase === "loading").length, 4);
  assert.equal(tailScreen.frames.filter(frame => frame.phase === "ready").length, 11);
});

test("CDP-18 dedicated Web Workers do not leak into inflight network quiet tracking", async () => {
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/worker")) {
      res.writeHead(200, { "content-type": "application/javascript", connection: "close" }).end("postMessage('ok');");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" }).end(
      `<!doctype html><link rel="icon" href="data:,"><h1>Workers ready</h1><script>
        for (let i = 0; i < 4; i++) new Worker("/worker.js?i=" + i);
      </script>`,
    );
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const options = captureOptionsSchema.parse({
      url: `http://127.0.0.1:${address.port}/`, viewport: { width: 800, height: 600 },
      throttle: "none", quietMs: 250, timeoutMs: 2500,
    });
    const result = await createCaptureDriver(createClock()).capture(options, new AbortController().signal, () => {});
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.equal(result.value.endedBy, "QUIET", "Dedicated Web Workers must not stall networkQuiet until HARD_TIMEOUT.");
    assert.ok(result.value.readyAtMs !== undefined && result.value.ttiMs < 2000);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("CDP-19 ready-tail micro-noise frames are dropped without resetting visual quiet or calling DOMSnapshot", async () => {
  let now = 10, domCalls = 0, visualChanges = 0;
  const clock: Clock = { now: () => timestampMs(now), after: () => () => {} };
  const timing = { tracking: true, hadLoader: false, readyAtMs: undefined as ReturnType<typeof timestampMs> | undefined, limitMs: timestampMs(10_000) };
  const session = {
    async send(method: string) {
      if (method === "Page.captureScreenshot") return { data: "AA==" };
      if (method === "DOMSnapshot.captureSnapshot") { domCalls++; return { strings: [], documents: [] }; }
      return {};
    },
  } as unknown as CDPSession;
  const deltas = new Map<string, { mean: number; peak: number }>([
    ["AA==:NOISE1", { mean: 0.00008, peak: 0.012 }],
    ["AA==:NOISE2", { mean: 0.00009, peak: 0.015 }],
    ["AA==:LOCAL", { mean: 0.0001, peak: 0.055 }],
    ["LOCAL:WAVE", { mean: 0.0012, peak: 0.02 }],
  ]);
  const screen = new Screencast(
    session, "main", viewportSchema.parse({ width: 800, height: 600 }),
    clock, timestampMs(0), timestampMs(0), new AbortController().signal,
    () => {}, () => {}, () => { visualChanges++; }, timing,
    async (prev, next) => {
      const value = deltas.get(`${prev}:${next}`) ?? { mean: 0, peak: 0 };
      return { mean: value.mean as never, peak: value.peak as never };
    },
  );
  await screen.seal(timestampMs(0), true);
  assert.equal(domCalls, 1);

  timing.readyAtMs = timestampMs(100);
  now = 200;
  screen.receive({ data: "NOISE1", metadata: { timestamp: 0.2 }, sessionId: 1 });
  await new Promise(resolve => setImmediate(resolve));
  now = 300;
  screen.receive({ data: "NOISE2", metadata: { timestamp: 0.3 }, sessionId: 2 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(screen.frames.length, 1, "Sub-threshold ready-tail noise must not be committed.");
  assert.equal(domCalls, 1, "Filtered micro-noise must not request DOMSnapshot.");
  assert.equal(visualChanges, 0, "Filtered micro-noise must not reset visual quiet.");

  now = 400;
  screen.receive({ data: "LOCAL", metadata: { timestamp: 0.4 }, sessionId: 3 });
  await new Promise(resolve => setImmediate(resolve));
  now = 500;
  screen.receive({ data: "WAVE", metadata: { timestamp: 0.5 }, sessionId: 4 });
  await new Promise(resolve => setImmediate(resolve));
  await screen.stop(timestampMs(600));
  assert.equal(screen.frames.length, 3, "Both localized peak changes and mean wave motion must be retained.");
  assert.equal(domCalls, 3);
  assert.equal(visualChanges, 2);
});

test("CDP-20 loopback dev-server HMR and SSE streams do not stall network quiet or emit false resource errors", async () => {
  for (const [type, url] of [
    ["EventSource", "http://localhost:3000/_next/webpack-hmr"],
    ["EventSource", "http://127.0.0.1:5173/events"],
    ["EventSource", "https://app.localhost:3000/sse"],
    ["Fetch", "http://localhost:5173/__vite_ping"],
    ["Fetch", "http://127.0.0.1:3000/__webpack_hmr"],
    ["XHR", "http://localhost:3000/sockjs-node/info?t=1"],
    ["Fetch", "http://localhost:8000/esbuild"],
  ] as const) {
    assert.equal(isDevServerBackgroundRequest(type, url), true, `${type} ${url}`);
    assert.equal(classifyRequest(type, url), "ignore", `${type} ${url}`);
  }
  assert.equal(classifyRequest("Document", "http://localhost:8000/esbuild"), "load");
  assert.equal(classifyRequest("Script", "http://localhost:5173/src/main.tsx"), "load");
  assert.equal(classifyRequest("Fetch", "http://localhost:5173/api/items"), "request");
  assert.equal(classifyRequest("EventSource", "https://cdn.example.net/stream"), "request");

  const openStreams: Array<() => void> = [];
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/_next/webpack-hmr") || req.url?.startsWith("/esbuild") || req.url?.startsWith("/sse")) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": connected\n\n");
      openStreams.push(() => res.end());
      return;
    }
    if (req.url === "/__vite_ping") {
      res.writeHead(404).end();
      return;
    }
    if (req.url === "/src/main.js") {
      res.writeHead(200, { "content-type": "application/javascript", connection: "close" })
        .end('document.querySelector("#app").innerHTML = "<h1>Local Dev Ready</h1><button>Launch</button>";');
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" }).end(
      `<!doctype html><link rel="icon" href="data:,"><main id="app"></main>
      <script type="module" src="/src/main.js"></script>
      <script>
        new EventSource("/_next/webpack-hmr");
        new EventSource("/esbuild");
        new EventSource("/sse");
        fetch("/__vite_ping").catch(() => {});
      </script>`,
    );
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const options = captureOptionsSchema.parse({
      url: `http://localhost:${address.port}/`, viewport: { width: 800, height: 600 },
      throttle: "none", quietMs: 250, timeoutMs: 3500,
    });
    const result = await createCaptureDriver(createClock()).capture(options, new AbortController().signal, () => {});
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.equal(result.value.endedBy, "QUIET", "Persistent loopback HMR/SSE streams must not stall quiet detection.");
    assert.ok(result.value.frames.some(frame => frame.dom?.nodes.some(node => node.label === "Local Dev Ready")));
    assert.equal(
      result.value.degradations.some(error => error.code === "CAPTURE_RESOURCE_ERROR"),
      false,
      "Ignored HMR pings/streams must not emit CAPTURE_RESOURCE_ERROR.",
    );
  } finally {
    for (const end of openStreams) end();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("CDP-21 self-signed https://localhost dev servers capture cleanly and unreachable localhost ports give actionable diagnostics", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pivoi-local-https-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
    "-keyout", keyPath, "-out", certPath,
  ], { stdio: "ignore" });
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  const httpsServer = createHttpsServer({ key, cert }, (_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" })
      .end('<!doctype html><link rel="icon" href="data:,"><main><h1>HTTPS Local Dev</h1></main>');
  });
  await new Promise<void>(resolve => httpsServer.listen(0, "127.0.0.1", resolve));
  const address = httpsServer.address();
  assert.ok(address && typeof address === "object");
  const closedPort = address.port;
  try {
    const options = captureOptionsSchema.parse({
      url: `https://localhost:${address.port}/`, viewport: { width: 800, height: 600 },
      throttle: "none", quietMs: 250, timeoutMs: 4000,
    });
    const result = await createCaptureDriver(createClock()).capture(options, new AbortController().signal, () => {});
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.equal(result.value.endedBy, "QUIET");
    assert.ok(result.value.frames.some(frame => frame.dom?.nodes.some(node => node.label === "HTTPS Local Dev")));
  } finally {
    httpsServer.closeAllConnections();
    await new Promise<void>(resolve => httpsServer.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }

  const refusedOptions = captureOptionsSchema.parse({
    url: `http://localhost:${closedPort}/`, viewport: { width: 800, height: 600 },
    throttle: "none", quietMs: 250, timeoutMs: 3000,
  });
  const refused = await createCaptureDriver(createClock()).capture(refusedOptions, new AbortController().signal, () => {});
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.error.code, "CAPTURE_FAILED");
    assert.match(refused.error.message, /Could not connect to local dev server.*ERR_CONNECTION_REFUSED/u);
  }
});

test("CDP-22 cold-start capture disables navigator.webdriver so visitor intro animations execute", async () => {
  const capture = await captureHtml(`<!doctype html><html><head><link rel="icon" href="data:,"><script>
    if (!navigator.webdriver) document.documentElement.classList.add("intro");
  </script><style>
    body{margin:0;background:#f7f5f0;font:700 42px system-ui}
    #intro-stage{display:none;position:fixed;inset:0;background:#bcced8;color:#122;place-items:center;z-index:10}
    html.intro #intro-stage{display:grid}
    main{padding:64px}
  </style></head><body>
    <div id="intro-stage"><h1>Opening envelope intro</h1></div>
    <main><h1 id="main-hero">Portfolio ready</h1></main>
    <script>
      if (document.documentElement.classList.contains("intro")) {
        setTimeout(() => {
          document.documentElement.classList.remove("intro");
        }, 320);
      }
    </script>
  </body></html>`, { quietMs: 250 });
  assert.equal(capture.endedBy, "QUIET");
  assert.ok(
    capture.frames.some(frame => frame.dom?.nodes.some(node => node.label === "Opening envelope intro")),
    "Pages gating visitor intros on !navigator.webdriver must render and capture the intro state.",
  );
  assert.ok(
    capture.frames.some(frame => frame.dom?.nodes.some(node => node.label === "Portfolio ready")),
    "The revealed hero must still be captured after the intro completes.",
  );
});

test("CDP-23 long non-loader intros retain proportional pre-ready transitions under tail motion and quiet cleanly on tail shimmer", async () => {
  const snapshot = { strings: [], documents: [] };
  let now = 20;
  const timing = {
    tracking: false,
    hadLoader: false,
    readyAtMs: undefined as ReturnType<typeof timestampMs> | undefined,
    limitMs: timestampMs(60_000),
  };
  const session = {
    async send(method: string) {
      return method === "Page.captureScreenshot"
        ? { data: Buffer.from(`f-${now}`).toString("base64") }
        : snapshot;
    },
  } as unknown as CDPSession;
  const protocol = new CaptureProtocol();
  protocol.record("begin", timestampMs(0));
  const screen = new Screencast(
    session,
    "main",
    viewportSchema.parse({ width: 800, height: 600 }),
    { now: () => timestampMs(now), after: () => () => {} },
    timestampMs(0),
    timestampMs(0),
    new AbortController().signal,
    note => {
      if (note.action !== "drain") protocol.record(note.action, timestampMs(now), note.frame);
    },
    () => {},
    () => {},
    timing,
  );
  await screen.seal(timestampMs(0), true);
  screen.firstPaint(timestampMs(5000));
  for (now = 5000; now <= 10_500; now += 100) await screen.seal(timestampMs(0), true);
  timing.readyAtMs = timestampMs(11_000);
  timing.tracking = true;
  for (now = 11_100; now <= 14_000; now += 100) await screen.seal(timestampMs(0), true);
  await screen.stop(timestampMs(14_000));
  const loading = screen.frames.filter(frame => frame.phase === "loading");
  const ready = screen.frames.filter(frame => frame.phase === "ready");
  assert.equal(screen.frames.length, 15);
  assert.ok(loading.length >= 8, `Expected >= 8 pre-ready transition frames for a 10.5s non-loader intro, got ${loading.length}.`);
  assert.ok(ready.length >= 3 && ready[0]?.timestampMs === 11_100, `Expected preserved first ready frame and tail coverage, got ${ready.length}.`);
  assert.deepEqual([...protocol.retained], screen.frames.map(frame => frame.id));

  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" }).end(`<!doctype html>
      <html><head><link rel="icon" href="data:,"><style>
        body{margin:0;background:#f8fafc;color:#111;font:700 40px system-ui}
        #stage{position:fixed;inset:0;display:grid;place-items:center;background:#bcced8;z-index:5}
        main{padding:64px}
        #shimmer-dot{position:fixed;top:4px;left:4px;width:2px;height:2px;background:#f7f8fa;animation:pulse 1s linear infinite alternate}
        @keyframes pulse{to{background:#fbfcfd}}
      </style></head><body>
        <div id="stage"><h1>Envelope Step 1</h1></div>
        <main><h1 id="settled">Hero Ready</h1><span id="shimmer-dot"></span></main>
        <script>
          setTimeout(() => { document.querySelector("#stage h1").textContent = "Envelope Step 2"; document.querySelector("#stage").style.background = "#9ab6c8"; }, 180);
          setTimeout(() => { document.querySelector("#stage").remove(); }, 420);
        </script>
      </body></html>`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const options = captureOptionsSchema.parse({
      url: `http://127.0.0.1:${address.port}/`,
      viewport: { width: 800, height: 600 },
      throttle: "none",
      quietMs: 300,
      timeoutMs: 4500,
    });
    const result = await createCaptureDriver(createClock(), createFrameComparator()).capture(options, new AbortController().signal, () => {});
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.equal(result.value.endedBy, "QUIET", "Post-ready micro-shimmer must settle via QUIET rather than burning READY_WINDOW.");
    assert.ok(result.value.frames.some(frame => frame.dom?.nodes.some(node => node.label === "Envelope Step 1")));
    assert.ok(result.value.frames.some(frame => frame.dom?.nodes.some(node => node.label === "Hero Ready")));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("CDP-24 ready capture seals aligned DOM when ready screencast frames are stale and comparator caches baselines", async () => {
  const solidPng = async (r: number, g: number, b: number) =>
    (await sharp({ create: { width: 160, height: 120, channels: 3, background: { r, g, b } } }).png().toBuffer()).toString("base64");
  const [pngA, pngB, pngC] = await Promise.all([solidPng(20, 30, 40), solidPng(200, 30, 40), solidPng(20, 210, 40)]);
  const vp = viewportSchema.parse({ width: 160, height: 120 });
  const sharedCmp = createFrameComparator();
  const [dAB, dAC, dBC] = await Promise.all([
    sharedCmp(pngA, pngB, vp).then(() => sharedCmp(pngA, pngB, vp)),
    sharedCmp(pngA, pngC, vp),
    sharedCmp(pngB, pngC, vp),
  ]);
  const fresh = async (x: string, y: string) => createFrameComparator()(x, y, vp);
  assert.deepEqual(dAB, await fresh(pngA, pngB));
  assert.deepEqual(dAC, await fresh(pngA, pngC));
  assert.deepEqual(dBC, await fresh(pngB, pngC));

  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" }).end(`<!doctype html>
      <html><head><link rel="icon" href="data:,"><style>
        body{margin:0;background:#101218;color:#f5f7fa;font:700 44px system-ui}
        .preloader{position:fixed;inset:0;display:grid;place-items:center;background:#112b42;z-index:10}
        main{padding:48px}
        #pulse{width:80px;height:40px;background:#4ea8de;margin-top:24px}
      </style></head><body>
        <div class="preloader">Loading scene</div>
        <main><h1 id="ready-hero" hidden>Ready hero</h1><div id="pulse" hidden></div></main>
        <script>
          const ch = new MessageChannel();
          const start = performance.now();
          let step = 0;
          function tick() {
            const elapsed = performance.now() - start;
            const pulse = document.getElementById("pulse");
            if (pulse && elapsed < 3650) {
              pulse.style.transform = "translateX(" + ((++step % 20) * 14) + "px)";
              pulse.textContent = String(step);
            }
            const end = performance.now() + 95;
            while (performance.now() < end) {}
            if (performance.now() - start < 4000) ch.port2.postMessage(null);
          }
          ch.port1.onmessage = tick;
          setTimeout(() => {
            document.querySelector(".preloader")?.remove();
            document.getElementById("ready-hero")?.removeAttribute("hidden");
            document.getElementById("pulse")?.removeAttribute("hidden");
            tick();
          }, 260);
        </script>
      </body></html>`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const options = captureOptionsSchema.parse({
      url: `http://127.0.0.1:${address.port}/`,
      viewport: { width: 800, height: 600 },
      throttle: "none",
      quietMs: 250,
      timeoutMs: 6500,
    });
    const result = await createCaptureDriver(createClock(), createFrameComparator()).capture(options, new AbortController().signal, () => {});
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.ok(result.value.frames.some(frame => frame.phase === "loading" && !frame.staleDom),
      "Expected aligned loading DOM before main-thread contention.");
    assert.ok(result.value.frames.some(frame => frame.phase === "ready" && frame.staleDom),
      "Expected stale ready-phase screencast frames during contention.");
    assert.ok(result.value.frames.some(frame => frame.phase === "ready" && !frame.staleDom && frame.dom?.nodes.some(node => node.selector === "#ready-hero")),
      "Expected aligned ready-phase DOM even when ready screencast frames missed the 50ms bound.");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 15_000);
