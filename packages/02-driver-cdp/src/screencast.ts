import type { CDPSession } from "playwright-core";
import {
  count, errorMessage, frameId, maxDomSkewMs, maxKeyframes, timestampMs,
  type AuditError, type CapturedFrame, type CaptureNotification, type Clock, type DomSnapshot, type TimestampMs, type Viewport,
} from "@peek/contracts";
import { waitForFrameAck } from "./barriers.ts";
import { computedStyles, decodeDom } from "./dom.ts";

interface ScreencastPayload {
  data: string;
  metadata: { timestamp?: number };
  sessionId: number;
}

interface Sample {
  data: string;
  timestamp: TimestampMs;
  generation: number;
}

export class Screencast {
  readonly frames: CapturedFrame[] = [];
  #accepting = true;
  #nextId = 1;
  #generation = 0;
  #latest: Sample | undefined;
  #active: Promise<void> | undefined;
  #fault: Error | undefined;
  #lastImage = "";
  #lastReceived = -Infinity;
  #resyncs = 0;

  constructor(
    private readonly session: CDPSession,
    private readonly frame: string,
    private readonly viewport: Viewport,
    private readonly clock: Clock,
    private readonly started: TimestampMs,
    private readonly startWallMs: TimestampMs,
    private readonly signal: AbortSignal,
    private readonly notify: (notification: CaptureNotification) => void,
    private readonly degrade: (code: AuditError["code"], message: string) => void,
    private readonly activity: () => void,
  ) {}

  elapsed(): TimestampMs {
    return timestampMs(this.clock.now() - this.started);
  }

  navigate(resetCommitted = false): void {
    this.#generation++;
    this.#latest = undefined;
    this.#lastImage = "";
    this.#resyncs = 0;
    if (resetCommitted && this.frames.length > 1) {
      for (const frame of this.frames.splice(1)) this.notify({ action: "drop", frame });
    }
  }

  receive(event: ScreencastPayload): void {
    void waitForFrameAck(this.session, count(event.sessionId), this.signal).catch(error => {
      if (this.#accepting && !this.signal.aborted) this.degrade("CAPTURE_BACKPRESSURE", `Screencast acknowledgement failed. ${errorMessage(error)}`);
    });
    if (!this.#accepting || this.signal.aborted || event.data === this.#lastImage) return;
    const received = this.elapsed();
    const wallTime = (event.metadata.timestamp ?? 0) * 1000 - this.startWallMs;
    const validTime = Math.abs(received - wallTime) < 1000 && Number.isFinite(wallTime);
    const timestamp = validTime ? timestampMs(Math.max(0, wallTime)) : received;
    if (!validTime) this.degrade("SCREENCAST_TIMESTAMP_UNAVAILABLE", "Used the CDP event receipt time for this frame.");
    if (timestamp <= this.#lastReceived) return;
    const previous = this.#lastReceived;
    this.#lastReceived = timestamp;
    this.#lastImage = event.data;
    this.activity();
    const last = this.frames.at(-1);
    if (this.frames.length >= 3 && last && timestamp - last.timestampMs < 44 && timestamp - previous < 44) return;
    const sample = { data: event.data, timestamp, generation: this.#generation };
    this.#latest = sample;
    if (!this.#active) this.#active = this.#pump();
  }

  async stop(): Promise<void> {
    this.#accepting = false;
    this.#latest = undefined;
    await this.#active;
    if (this.#fault) throw this.#fault;
  }

  async seal(cutoff: TimestampMs, needsInterval: boolean): Promise<void> {
    const generation = this.#generation;
    const begin = this.elapsed();
    const screenshot = await this.session.send("Page.captureScreenshot", { format: "png", fromSurface: true },
      { signal: this.signal, timeout: 350 });
    const timestamp = timestampMs(Math.max(cutoff + 0.001, (begin + this.elapsed()) / 2));
    if (!needsInterval && screenshot.data === this.frames.at(-1)?.png) return;
    await this.#record({ data: screenshot.data, timestamp, generation });
  }

  async #pump(): Promise<void> {
    try {
      while (this.#latest && this.#accepting && !this.signal.aborted) {
        const sample = this.#latest;
        this.#latest = undefined;
        const stalePainted = await this.#record(sample);
        if (
          stalePainted &&
          sample.generation > 0 &&
          !this.#latest &&
          this.#accepting &&
          !this.signal.aborted &&
          this.#resyncs < 2 &&
          !this.frames.slice(1).some(frame => !frame.staleDom)
        ) {
          this.#resyncs++;
          try {
            await this.seal(this.elapsed(), true);
          } catch (error) {
            if (this.signal.aborted) throw error;
            this.degrade("DOM_SNAPSHOT_UNAVAILABLE", `Aligned DOM recovery failed. ${errorMessage(error)}`);
          }
        }
      }
    } catch (error) {
      this.#fault = error instanceof Error ? error : new Error(errorMessage(error));
      this.#accepting = false;
    } finally {
      this.#active = undefined;
    }
  }

  async #record(sample: Sample): Promise<boolean> {
    if (sample.timestamp <= (this.frames.at(-1)?.timestampMs ?? -1)) return false;
    const before = this.elapsed();
    let dom: DomSnapshot | null = null;
    let domSkewMs: TimestampMs | undefined;
    let hadVisibleDom = false;
    try {
      const snapshot = await this.session.send("DOMSnapshot.captureSnapshot", { computedStyles },
        { signal: this.signal, timeout: 100 });
      const after = this.elapsed();
      const midpoint = timestampMs((before + after) / 2);
      const skew = Math.max(Math.abs(before - sample.timestamp), Math.abs(after - sample.timestamp));
      domSkewMs = timestampMs(skew);
      const nodes = decodeDom(snapshot, this.frame, this.viewport);
      hadVisibleDom = nodes.length > 0;
      if (skew <= maxDomSkewMs) {
        dom = { id: this.#nextId, timestampMs: midpoint, skewMs: timestampMs(skew), nodes };
      } else {
        this.degrade("DOM_SNAPSHOT_STALE", "One or more frames exceeded the 50ms DOM alignment bound.");
      }
    } catch (error) {
      if (!this.signal.aborted) this.degrade("DOM_SNAPSHOT_UNAVAILABLE", `DOM snapshot failed. ${errorMessage(error)}`);
    }
    if (this.signal.aborted || this.#generation !== sample.generation
      || sample.timestamp <= (this.frames.at(-1)?.timestampMs ?? -1)) return false;
    if (this.frames.length >= maxKeyframes) this.#retire(sample.timestamp);
    const frame: CapturedFrame = {
      id: frameId(this.#nextId++), timestampMs: sample.timestamp, png: sample.data, dom, staleDom: dom === null,
      ...(domSkewMs !== undefined ? { domSkewMs } : {}),
    };
    this.frames.push(frame);
    this.notify({ action: "frame", frame });
    return hadVisibleDom && dom === null;
  }

  #retire(incoming: TimestampMs): void {
    let index = 1;
    let min = Infinity;
    for (let i = 1; i < this.frames.length; i++) {
      const current = this.frames[i], before = this.frames[i - 1], after = this.frames[i + 1];
      if (!current || !before) continue;
      const age = (after?.timestampMs ?? incoming) - before.timestampMs;
      const cost = age * (current.dom ? 2 : 1);
      if (cost < min) { min = cost; index = i; }
    }
    const [frame] = this.frames.splice(index, 1);
    if (frame) this.notify({ action: "drop", frame });
  }
}
