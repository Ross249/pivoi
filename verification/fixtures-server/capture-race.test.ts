import assert from "node:assert/strict";
import { test } from "node:test";
import type { CDPSession } from "playwright-core";
import { timestampMs, viewportSchema, type CaptureNotification, type Clock } from "@peek/contracts";
import { CaptureProtocol } from "@peek/orchestrator";
import { waitForCdpQuietWindow } from "../../packages/02-driver-cdp/src/barriers.ts";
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

test("CDP-4 seal overlaps screenshot and DOM snapshot to keep skew within 50ms under heavy DOM load", async () => {
  let now = 1000;
  const order: string[] = [];
  const screenshotGate = Promise.withResolvers<void>();
  const domGate = Promise.withResolvers<void>();
  const clock: Clock = { now: () => timestampMs(now), after: () => () => {} };
  const session = {
    async send(command: string) {
      order.push(command);
      if (command === "Page.captureScreenshot") {
        await screenshotGate.promise;
        return { data: "Aw==" };
      }
      if (command === "DOMSnapshot.captureSnapshot") {
        await domGate.promise;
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
  const sealed = screen.seal(timestampMs(990), true);
  assert.deepEqual(order, ["DOMSnapshot.captureSnapshot", "Page.captureScreenshot"]);
  now = 1030;
  screenshotGate.resolve();
  await Promise.resolve();
  now = 1045;
  domGate.resolve();
  await sealed;
  assert.equal(screen.frames.length, 1);
  assert.equal(screen.frames[0]?.staleDom, false, "Concurrent seal must keep skew (30ms) within the 50ms bound.");
  assert.ok((screen.frames[0]?.domSkewMs ?? 999) <= 30.1);
});
