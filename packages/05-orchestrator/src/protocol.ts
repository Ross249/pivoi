import {
  count, failure, maxBufferedFrames, maxDomSkewMs, success, traceEntrySchema,
  type CapturedFrame, type FrameId, type Phase, type Result, type TimestampMs, type TraceEntry,
} from "@pivoi/contracts";

type Probe = Pick<TraceEntry, "frameId" | "frameTimestampMs" | "domTimestampMs" | "staleDom">;
const empty: Probe = { frameId: null, frameTimestampMs: null, domTimestampMs: null, staleDom: false };
const exits = {
  begin: "CAPTURING", drain: "DRAINING", score: "SCORING", complete: "DONE", abort: "ABORTED",
} as const;

function frameProbe(frame: CapturedFrame): Probe {
  return { frameId: frame.id, frameTimestampMs: frame.timestampMs,
    domTimestampMs: frame.dom?.timestampMs ?? null, staleDom: frame.staleDom };
}

export class CaptureProtocol {
  #phase: Phase = "INIT";
  #lastFrame: TraceEntry | undefined;
  #retained = new Set<FrameId>();
  #inflight = new Set<FrameId>();
  #resolved = new Set<FrameId>();
  readonly trace: TraceEntry[] = [];

  get phase(): Phase { return this.#phase; }
  get retained(): ReadonlySet<FrameId> { return this.#retained; }

  #transition(entry: TraceEntry): void {
    const { action, frameId, frameTimestampMs, domTimestampMs, staleDom } = entry;
    const phase = this.#phase;
    const isCapture = phase === "CAPTURING" || phase === "DRAINING";
    if (phase === "DONE" || phase === "ABORTED") throw new Error("The protocol already has a terminal outcome.");
    switch (action) {
      case "begin":
        if (phase !== "INIT") throw new Error("Capture begins once.");
        break;
      case "frame":
        if (!isCapture || frameId === null || frameTimestampMs === null || this.#retained.size >= maxBufferedFrames
          || frameId <= (this.#lastFrame?.frameId ?? 0) || frameTimestampMs <= (this.#lastFrame?.frameTimestampMs ?? -1)) {
          throw new Error("Frames must be in order with space in the capture buffer.");
        }
        if (staleDom ? domTimestampMs !== null : domTimestampMs === null || Math.abs(domTimestampMs - frameTimestampMs) > maxDomSkewMs) {
          throw new Error("DOM evidence exceeds the allowed frame skew.");
        }
        this.#lastFrame = entry;
        this.#retained.add(frameId);
        break;
      case "drop":
        if (!isCapture || frameId === null || this.#retained.values().next().value === frameId || !this.#retained.delete(frameId)) {
          throw new Error("A drop requires a retained non-initial frame before scoring.");
        }
        break;
      case "drain":
        if (phase !== "CAPTURING") throw new Error("Drain follows capture.");
        break;
      case "score":
        if (phase !== "DRAINING" || !this.#retained.size) throw new Error("Scoring requires a drained capture.");
        break;
      case "request":
        if (phase !== "SCORING" || frameId === null || !this.#retained.has(frameId)
          || this.#inflight.has(frameId) || this.#resolved.has(frameId)) throw new Error("Each retained frame gets one arbitration.");
        this.#inflight.add(frameId);
        break;
      case "resolve":
        if (phase !== "SCORING" || frameId === null || !this.#inflight.delete(frameId)) {
          throw new Error("A resolution must match an outstanding arbitration.");
        }
        this.#resolved.add(frameId);
        break;
      case "complete":
        if (phase !== "SCORING" || this.#inflight.size || this.#retained.size !== this.#resolved.size) {
          throw new Error("Completion requires all retained frames to be settled.");
        }
        break;
      case "abort":
        this.#inflight.clear();
        break;
    }
    if (action !== "frame" && action !== "drop" && (frameTimestampMs !== null || domTimestampMs !== null || staleDom)) {
      throw new Error("Timing and alignment evidence belong on frame events.");
    }
    if (["begin", "drain", "score", "complete", "abort"].includes(action) && frameId !== null) {
      throw new Error("Phase transitions cannot reference frames.");
    }
    this.#phase = action in exits ? exits[action as keyof typeof exits] : phase;
  }

  record(action: TraceEntry["action"], timestampMs: TimestampMs, frame: CapturedFrame | FrameId | null = null): void {
    if (timestampMs < (this.trace.at(-1)?.timestampMs ?? 0)) throw new Error("Trace event time moved backwards.");
    const probe = frame && typeof frame === "object" ? frameProbe(frame) : { ...empty, frameId: frame };
    const entry = { phase: this.#phase, action, timestampMs, ...probe, buffered: count(this.#retained.size) };
    this.#transition(entry);
    entry.phase = this.#phase;
    entry.buffered = count(this.#retained.size);
    this.trace.push(entry);
  }

  static validate(untrusted: readonly unknown[]): Result<Phase> {
    const replay = new CaptureProtocol();
    try {
      for (const candidate of untrusted) {
        const entry = traceEntrySchema.parse(candidate);
        if (entry.timestampMs < (replay.trace.at(-1)?.timestampMs ?? 0)) throw new Error("Trace event time moved backwards.");
        replay.#transition(entry);
        if (entry.phase !== replay.phase || entry.buffered !== replay.#retained.size) throw new Error("Trace state differs from the capture protocol.");
        replay.trace.push(entry);
      }
      if (replay.phase !== "DONE" && replay.phase !== "ABORTED") throw new Error("Trace has no terminal outcome.");
      return success(replay.phase);
    } catch (error) {
      return failure("CONTRACT_INVALID", error instanceof Error ? error.message : String(error));
    }
  }
}
