import type { CDPSession } from "playwright-core";
import {
  count, errorMessage, frameId, maxDomSkewMs, maxKeyframes, pageScale, timestampMs,
  type AuditError, type CapturedFrame, type CaptureNotification, type Clock, type DomSnapshot, type FrameDelta,
  type PageScale, type TimestampMs, type Viewport,
} from "@pivoi/contracts";
import { waitForFrameAck } from "./barriers.ts";
import { computedStyles, decodeDom, type MediaSizes } from "./dom.ts";

const tailMinMeanChange = 0.00025;
const tailMinPeakChange = 0.04;

interface ScreencastPayload {
  data: string;
  metadata: { timestamp?: number; pageScaleFactor?: number };
  sessionId: number;
}

interface Sample {
  data: string;
  timestamp: TimestampMs;
  generation: number;
  scale: PageScale;
}

interface CaptureTiming {
  readonly tracking: boolean;
  readonly hadLoader?: boolean;
  readonly readyAtMs: TimestampMs | undefined;
  readonly limitMs: TimestampMs;
}

function nearest(frames: CapturedFrame[], time: TimestampMs) {
  return frames.reduce((best, frame) =>
    Math.abs(frame.timestampMs - time) < Math.abs(best.timestampMs - time) ? frame : best);
}

export class Screencast {
  readonly frames: CapturedFrame[] = [];
  readonly mediaSizes: MediaSizes = new Map();
  #accepting = true;
  #nextId = 1;
  #generation = 0;
  #latest: Sample | undefined;
  #active: Promise<void> | undefined;
  #fault: Error | undefined;
  #lastImage = "";
  #lastReceived = -Infinity;
  #firstPaintMs: TimestampMs | undefined;
  #scale = pageScale(1);

  private readonly session: CDPSession;
  private readonly frame: string;
  private readonly viewport: Viewport;
  private readonly clock: Clock;
  private readonly started: TimestampMs;
  private readonly startWallMs: TimestampMs;
  private readonly signal: AbortSignal;
  private readonly notify: (notification: CaptureNotification) => void;
  private readonly degrade: (code: AuditError["code"], message: string) => void;
  private readonly visualChange: () => void;
  private readonly timing: CaptureTiming | undefined;
  private readonly frameDelta: FrameDelta | undefined;

  constructor(
    session: CDPSession,
    frame: string,
    viewport: Viewport,
    clock: Clock,
    started: TimestampMs,
    startWallMs: TimestampMs,
    signal: AbortSignal,
    notify: (notification: CaptureNotification) => void,
    degrade: (code: AuditError["code"], message: string) => void,
    visualChange: () => void,
    timing?: CaptureTiming,
    frameDelta?: FrameDelta,
  ) {
    this.session = session;
    this.frame = frame;
    this.viewport = viewport;
    this.clock = clock;
    this.started = started;
    this.startWallMs = startWallMs;
    this.signal = signal;
    this.notify = notify;
    this.degrade = degrade;
    this.visualChange = visualChange;
    this.timing = timing;
    this.frameDelta = frameDelta;
  }

  elapsed(): TimestampMs {
    return timestampMs(this.clock.now() - this.started);
  }

  navigate(resetCommitted = false): void {
    this.#generation++;
    this.mediaSizes.clear();
    this.#latest = undefined;
    this.#lastImage = "";
    this.#firstPaintMs = undefined;
    this.#scale = pageScale(1);
    if (resetCommitted && this.frames.length > 1) {
      for (const frame of this.frames.splice(1)) this.notify({ action: "drop", frame });
    }
    if (this.frames[0]) delete this.frames[0].phase;
  }

  firstPaint(time: TimestampMs): void { this.#firstPaintMs ??= time; }

  get latestPng(): string { return this.#lastImage; }

  receive(event: ScreencastPayload, accept = true): void {
    void waitForFrameAck(this.session, count(event.sessionId), this.signal).catch(error => {
      if (this.#accepting && !this.signal.aborted) this.degrade("CAPTURE_BACKPRESSURE", `Screencast acknowledgement failed. ${errorMessage(error)}`);
    });
    if (!accept || !this.#accepting || this.signal.aborted || event.data === this.#lastImage) return;
    const received = this.elapsed();
    const wallTime = (event.metadata.timestamp ?? 0) * 1000 - this.startWallMs;
    const validTime = Math.abs(received - wallTime) < 1000 && Number.isFinite(wallTime);
    const timestamp = validTime ? timestampMs(Math.max(0, wallTime)) : received;
    if (!validTime) this.degrade("SCREENCAST_TIMESTAMP_UNAVAILABLE", "Used the CDP event receipt time for this frame.");
    if (timestamp <= this.#lastReceived) return;
    const previous = this.#lastReceived;
    this.#lastReceived = timestamp;
    this.#lastImage = event.data;
    const inTail = this.frameDelta !== undefined && this.timing?.readyAtMs !== undefined && timestamp >= this.timing.readyAtMs;
    if (!inTail) this.visualChange();
    const last = this.frames.at(-1);
    if (this.frames.length >= 3 && last && timestamp - last.timestampMs < 44 && timestamp - previous < 44) return;
    this.#scale = pageScale(event.metadata.pageScaleFactor ?? 1);
    const sample = { data: event.data, timestamp, generation: this.#generation, scale: this.#scale };
    this.#latest = sample;
    if (!this.#active) this.#active = this.#pump();
  }

  async stop(cutoff?: TimestampMs): Promise<void> {
    this.#accepting = false;
    const pending = this.#latest;
    this.#latest = undefined;
    await this.#active;
    if (this.#fault) throw this.#fault;
    if (pending && cutoff !== undefined && pending.timestamp <= cutoff && !this.signal.aborted) await this.#record(pending);
    if (cutoff !== undefined) {
      for (const frame of this.frames.filter(frame => frame.timestampMs > cutoff)) this.#drop(frame);
    }
    this.#markPhases();
  }

  async seal(cutoff: TimestampMs, needsInterval: boolean, retryStaleDom = false): Promise<void> {
    const generation = this.#generation;
    const grab = async () => {
      const screenshot = await this.session.send("Page.captureScreenshot", { format: "png", fromSurface: true },
        { signal: this.signal, timeout: 2500 });
      const timestamp = timestampMs(Math.max(cutoff + 0.001, this.elapsed()));
      return { screenshot, timestamp };
    };
    let { screenshot, timestamp } = await grab();
    if (!needsInterval && screenshot.data === this.frames.at(-1)?.png) return;
    if (!retryStaleDom) {
      await this.#record({ data: screenshot.data, timestamp, generation, scale: this.#scale }, true);
      return;
    }
    if (timestamp <= (this.frames.at(-1)?.timestampMs ?? -1)) return;
    let measured = await this.#snapshotDom(timestamp, this.#scale, false);
    if (measured.dom === null && !this.signal.aborted) {
      const retry = await grab();
      screenshot = retry.screenshot;
      timestamp = retry.timestamp;
      measured = await this.#snapshotDom(timestamp, this.#scale, true);
    }
    this.#commit({ data: screenshot.data, timestamp, generation, scale: this.#scale }, measured.dom, measured.domSkewMs, true);
  }

  async #pump(): Promise<void> {
    try {
      while (this.#latest && this.#accepting && !this.signal.aborted) {
        const sample = this.#latest;
        this.#latest = undefined;
        await this.#record(sample);
      }
    } catch (error) {
      this.#fault = error instanceof Error ? error : new Error(errorMessage(error));
      this.#accepting = false;
    } finally {
      this.#active = undefined;
    }
  }

  async #snapshotDom(sampleTimestamp: TimestampMs, scale: PageScale, reportDegradation: boolean): Promise<{
    dom: DomSnapshot | null;
    domSkewMs?: TimestampMs;
  }> {
    const before = this.elapsed();
    let dom: DomSnapshot | null = null;
    let domSkewMs: TimestampMs | undefined;
    try {
      const snapshot = await this.session.send("DOMSnapshot.captureSnapshot", { computedStyles },
        { signal: this.signal, timeout: 250 });
      const after = this.elapsed();
      const midpoint = timestampMs((before + after) / 2);
      const skew = Math.max(Math.abs(before - sampleTimestamp), Math.abs(after - sampleTimestamp));
      domSkewMs = timestampMs(skew);
      if (skew <= maxDomSkewMs) {
        dom = { id: this.#nextId, timestampMs: midpoint, skewMs: timestampMs(skew), nodes: decodeDom(snapshot, this.frame, this.viewport, scale, this.mediaSizes) };
      } else if (reportDegradation) {
        this.degrade("DOM_SNAPSHOT_STALE", "One or more frames exceeded the 50ms DOM alignment bound.");
      }
    } catch (error) {
      if (reportDegradation && !this.signal.aborted) {
        this.degrade("DOM_SNAPSHOT_UNAVAILABLE", `DOM snapshot failed. ${errorMessage(error)}`);
      }
    }
    return domSkewMs !== undefined ? { dom, domSkewMs } : { dom };
  }

  async #record(sample: Sample, sealed = false): Promise<void> {
    if (sample.timestamp <= (this.frames.at(-1)?.timestampMs ?? -1)) return;
    if (!sealed && this.frameDelta && this.timing?.readyAtMs !== undefined && sample.timestamp >= this.timing.readyAtMs) {
      const baseline = this.frames.at(-1)?.png;
      if (baseline) {
        try {
          const delta = await this.frameDelta(baseline, sample.data, this.viewport);
          if (delta.mean < tailMinMeanChange && delta.peak < tailMinPeakChange) return;
        } catch (error) {
          if (!this.signal.aborted) {
            this.degrade("CAPTURE_BACKPRESSURE", `Visual delta check failed. ${errorMessage(error)}`);
          }
        }
      }
      this.visualChange();
    }
    if (this.elapsed() - sample.timestamp > maxDomSkewMs) {
      this.degrade("DOM_SNAPSHOT_STALE", "One or more frames exceeded the 50ms DOM alignment bound.");
      this.#commit(sample, null, undefined, sealed);
      return;
    }
    const { dom, domSkewMs } = await this.#snapshotDom(sample.timestamp, sample.scale, true);
    this.#commit(sample, dom, domSkewMs, sealed);
  }

  #commit(sample: Sample, dom: DomSnapshot | null, domSkewMs: TimestampMs | undefined, sealed = false): void {
    if (this.signal.aborted || this.#generation !== sample.generation
      || !sealed && this.timing && sample.timestamp > this.timing.limitMs
      || sample.timestamp <= (this.frames.at(-1)?.timestampMs ?? -1)) return;
    const frame: CapturedFrame = {
      id: frameId(this.#nextId++), timestampMs: sample.timestamp, png: sample.data, dom, staleDom: dom === null,
      ...(domSkewMs !== undefined ? { domSkewMs } : {}),
    };
    this.frames.push(frame);
    this.#markPhases();
    if (this.frames.length > maxKeyframes) this.#retire();
    this.notify({ action: "frame", frame });
  }

  #markPhases(): void {
    if (!this.timing || !this.timing.tracking) return;
    const { readyAtMs } = this.timing;
    const hadLoader = this.timing.hadLoader ?? true;
    if (!hadLoader && readyAtMs !== undefined && !this.frames.some(frame => frame.timestampMs >= readyAtMs)) return;
    for (const frame of this.frames) {
      frame.phase = readyAtMs !== undefined && frame.timestampMs >= readyAtMs ? "ready" : "loading";
    }
    if (readyAtMs === undefined || !hadLoader) return;
    const loading = this.frames.filter(frame => frame.timestampMs < readyAtMs);
    if (loading.length <= 4) return;
    const first = loading[0], second = loading[1], last = loading.at(-1);
    if (!first || !second || !last) return;
    const painted = this.#firstPaintMs === undefined ? second : nearest(loading.slice(1), this.#firstPaintMs);
    const middle = nearest(loading, timestampMs((first.timestampMs + last.timestampMs) / 2));
    const keep = new Set([first, painted, middle, last]);
    for (const frame of loading) if (!keep.has(frame)) this.#drop(frame);
  }

  #retire(): void {
    const ready = this.timing?.readyAtMs !== undefined && this.timing.tracking;
    const hadLoader = this.timing?.hadLoader ?? true;
    const loading = ready ? this.frames.filter(frame => frame.phase === "loading") : [];
    const trimLoading = hadLoader && loading.length > 4;
    const painted = this.#firstPaintMs !== undefined ? nearest(this.frames.slice(1), this.#firstPaintMs) : this.frames[1];
    const firstReady = ready ? this.frames.find(frame => frame.phase === "ready") : undefined;
    const protect = new Set<CapturedFrame | undefined>(
      !ready
        ? [painted]
        : hadLoader
          ? trimLoading
            ? [loading[0], this.#firstPaintMs !== undefined ? nearest(loading.slice(1), this.#firstPaintMs) : loading[1], loading.at(-1)]
            : [firstReady]
          : [painted, firstReady],
    );
    let index = 1;
    let min = Infinity;
    for (let i = 1; i < this.frames.length - 1; i++) {
      const current = this.frames[i], before = this.frames[i - 1], after = this.frames[i + 1];
      if (!current || !before || !after || protect.has(current)) continue;
      if (ready && hadLoader && (trimLoading ? current.phase !== "loading" : current.phase === "loading")) continue;
      const age = after.timestampMs - before.timestampMs;
      const cost = age * (current.dom ? 2 : 1);
      if (cost < min) { min = cost; index = i; }
    }
    const victim = this.frames[index];
    if (victim) this.#drop(victim);
  }

  #drop(frame: CapturedFrame): void {
    this.frames.splice(this.frames.indexOf(frame), 1);
    this.notify({ action: "drop", frame });
  }
}
