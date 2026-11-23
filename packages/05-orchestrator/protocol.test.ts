import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  arbiterChoiceSchema, captureBundleSchema, captureOptionsSchema, count, failure, frameSchema,
  saliencyFrameSchema, success, timestampMs, type ArbiterPort, type CaptureBundle, type CapturePort,
  type Clock, type MathPort, type SaliencyPort, type TraceEntry,
} from "@pivoi/contracts";
import { CaptureProtocol, runAudit } from "./src/index.ts";

const frame = frameSchema.parse({ id: 1, timestampMs: 1, png: "iVBORw0KGgo=", dom: null, staleDom: true });
const second = frameSchema.parse({ ...frame, id: 2, timestampMs: 2 });
const third = frameSchema.parse({ ...frame, id: 3, timestampMs: 3 });
const at = timestampMs(10);
const captureOptions = captureOptionsSchema.parse({
  url: "https://example.test/", viewport: { width: 800, height: 600 }, throttle: "none", quietMs: 500, timeoutMs: 2000,
});

function virtualClock() {
  let now = 0;
  const timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
  const clock: Clock = {
    now: () => timestampMs(now),
    after(duration, fn) {
      const entry = { at: now + duration, fn, cancelled: false };
      timers.push(entry);
      return () => { entry.cancelled = true; };
    },
  };
  return {
    clock,
    advance(ms: number) {
      now += ms;
      for (const entry of timers) {
        if (!entry.cancelled && entry.at <= now) {
          entry.cancelled = true;
          entry.fn();
        }
      }
    },
  };
}

function makeBundle(frames: readonly typeof frame[]): CaptureBundle {
  const end = frames.at(-1)?.timestampMs ?? timestampMs(1);
  return captureBundleSchema.parse({
    url: captureOptions.url, viewport: captureOptions.viewport, frames: [...frames], events: [],
    ttiMs: end, durationMs: end, endedBy: "QUIET", degradations: [],
  });
}

function makePorts(overrides: Partial<{
  capture: CapturePort;
  saliency: SaliencyPort;
  arbiter: ArbiterPort;
  math: MathPort;
  clock: Clock;
}> = {}) {
  const vc = virtualClock();
  const baseMath: MathPort = {
    qualityFlags: () => [],
    ground: () => [],
    measure: (bundle, senses) => ({
      metrics: {
        pCLS: 0 as never, rawCLS: 0 as never, TTFA: null, AHI: 0 as never, churn: 1 as never,
        closedLoopDistance: 0 as never, hijackCount: count(0), focalDeadGazeMs: timestampMs(0),
        focalDeadGazeSelector: null,
        entropy: bundle.frames.map((item, i) => ({
          frameId: item.id, timestampMs: item.timestampMs, bits: senses[i]?.entropy ?? (0 as never),
        })),
      },
      shifts: [], hijacks: [], anomalies: [], degradations: [],
    }),
  };
  return {
    vc,
    ports: {
      clock: overrides.clock ?? vc.clock,
      capture: overrides.capture ?? {
        async capture(_options, _signal, notify) {
          notify({ action: "frame", frame });
          vc.advance(2);
          notify({ action: "frame", frame: second });
          vc.advance(2);
          notify({ action: "drain" });
          return success(makeBundle([frame, second]));
        },
      },
      saliency: overrides.saliency ?? {
        async analyze(bundle) {
          return success({
            model: "heuristic", degradations: [],
            frames: bundle.frames.map(item => saliencyFrameSchema.parse({
              frameId: item.id, map: { columns: 1, rows: 1, values: [1] }, motionPeak: 0, staticPeak: 0,
              change: 0, motionPoint: null, entropy: 0, anomalies: [],
            })),
          });
        },
      },
      arbiter: overrides.arbiter ?? {
        modelId: "jev-test",
        async choose() {
          return success({
            source: "rule", degradations: [],
            choice: arbiterChoiceSchema.parse({
              index: null, confidence: 1, probabilities: [1], attribution: "NORMAL", tokens: null,
            }),
          });
        },
      },
      math: overrides.math ?? baseMath,
    },
  };
}

function scoring(): CaptureProtocol {
  const protocol = new CaptureProtocol();
  protocol.record("begin", at);
  protocol.record("frame", at, frame);
  protocol.record("drain", at);
  protocol.record("frame", at, second);
  protocol.record("score", at);
  return protocol;
}

test("TLA-1 checks live and replayed ordering, alignment and terminal outcomes", () => {
  const protocol = scoring();
  protocol.record("request", at, frame.id);
  assert.throws(() => protocol.record("complete", at), /all retained frames/u);
  assert.throws(() => protocol.record("request", at, frame.id), /one arbitration/u);
  protocol.record("request", at, second.id);
  protocol.record("resolve", at, second.id);
  protocol.record("resolve", at, frame.id);
  protocol.record("complete", at);
  assert.deepEqual(CaptureProtocol.validate(protocol.trace), { ok: true, value: "DONE" });
  const forged = protocol.trace.map((entry): TraceEntry => entry.action === "frame"
    ? { ...entry, staleDom: false, domTimestampMs: timestampMs(999) } : entry);
  assert.equal(CaptureProtocol.validate(forged).ok, false);
  assert.equal(CaptureProtocol.validate(protocol.trace.map(entry => ({ ...entry, buffered: count(0) }))).ok, false);
  assert.throws(() => protocol.record("abort", at), /terminal/u);
});

test("TLA-2 abort settles outstanding work with a single terminal outcome", () => {
  const protocol = scoring();
  protocol.record("request", at, frame.id);
  protocol.record("abort", at);
  assert.deepEqual(CaptureProtocol.validate(protocol.trace), { ok: true, value: "ABORTED" });
});

test("TLA-3 runAudit completes with a validated trace and handles capture backpressure drops", async () => {
  const { ports, vc } = makePorts({
    capture: {
      async capture(_options, _signal, notify) {
        notify({ action: "frame", frame });
        vc.advance(2);
        notify({ action: "frame", frame: second });
        vc.advance(2);
        notify({ action: "drop", frame: second });
        vc.advance(2);
        notify({ action: "frame", frame: third });
        vc.advance(2);
        notify({ action: "drain" });
        return success(makeBundle([frame, third]));
      },
    },
  });
  const result = await runAudit(ports, captureOptions, "offline", timestampMs(5000));
  assert.equal(result.report.ok, true);
  assert.deepEqual(CaptureProtocol.validate(result.trace), { ok: true, value: "DONE" });
  assert.ok(result.trace.some(entry => entry.action === "drop" && entry.frameId === second.id));
});

test("TLA-4 runAudit terminates cleanly in ABORTED on target crash and hard deadline", async () => {
  const crash = makePorts({
    capture: {
      async capture(_options, _signal, notify) {
        notify({ action: "frame", frame });
        return failure("TARGET_GONE", "Renderer crashed");
      },
    },
  });
  const crashed = await runAudit(crash.ports, captureOptions, "offline", timestampMs(5000));
  assert.equal(crashed.report.ok, false);
  if (!crashed.report.ok) assert.equal(crashed.report.error.code, "TARGET_GONE");
  assert.deepEqual(CaptureProtocol.validate(crashed.trace), { ok: true, value: "ABORTED" });

  const deadline = makePorts({
    capture: {
      async capture(_options, signal, notify) {
        notify({ action: "frame", frame });
        return await new Promise(resolve => {
          signal.addEventListener("abort", () => resolve(failure("AUDIT_DEADLINE", "Cancelled")), { once: true });
          deadline.vc.advance(5000);
        });
      },
    },
  });
  const timedOut = await runAudit(deadline.ports, captureOptions, "offline", timestampMs(1000));
  assert.equal(timedOut.report.ok, false);
  if (!timedOut.report.ok) assert.equal(timedOut.report.error.code, "AUDIT_DEADLINE");
  assert.deepEqual(CaptureProtocol.validate(timedOut.trace), { ok: true, value: "ABORTED" });
});

test("TLA-5 runAudit aborts when orphan shift attribution violates NoOrphanShiftAttribution", async () => {
  const { ports } = makePorts();
  const baseMeasure = ports.math.measure;
  ports.math = {
    ...ports.math,
    measure(bundle, senses, focus) {
      const measured = baseMeasure(bundle, senses, focus);
      return {
        ...measured,
        degradations: [{ code: "SHIFT_ATTRIBUTION_MISSING", message: "1 visible layout shift lacked a frame interval." }],
      };
    },
  };
  const result = await runAudit(ports, captureOptions, "offline", timestampMs(5000));
  assert.equal(result.report.ok, false);
  if (!result.report.ok) assert.equal(result.report.error.code, "SHIFT_ATTRIBUTION_MISSING");
  assert.deepEqual(CaptureProtocol.validate(result.trace), { ok: true, value: "ABORTED" });
});

test("TLA-6 runAudit cancels sibling arbitration workers cleanly on cassette miss", async () => {
  let calls = 0;
  let siblingAborted = false;
  const { ports } = makePorts({
    arbiter: {
      modelId: "jev-test",
      async choose(_input, signal) {
        const current = ++calls;
        if (current === 1) return failure("JEV_CASSETTE_MISS", "Missing cassette");
        return await new Promise(resolve => {
          if (signal.aborted) {
            siblingAborted = true;
            resolve(failure("AUDIT_DEADLINE", "Cancelled"));
            return;
          }
          signal.addEventListener("abort", () => {
            siblingAborted = true;
            resolve(failure("AUDIT_DEADLINE", "Cancelled"));
          }, { once: true });
        });
      },
    },
  });
  const result = await runAudit(ports, captureOptions, "replay", timestampMs(5000));
  assert.equal(result.report.ok, false);
  if (!result.report.ok) assert.equal(result.report.error.code, "JEV_CASSETTE_MISS");
  assert.equal(siblingAborted, true);
  assert.deepEqual(CaptureProtocol.validate(result.trace), { ok: true, value: "ABORTED" });
});
