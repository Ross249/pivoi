import { entropy, fuseSaliency } from "@pivoi/core-math";
import {
  errorMessage,
  failure,
  saliencyWeight,
  success,
  type AuditError,
  type CaptureBundle,
  type LayoutShift,
  type FrameId,
  type NormalizedRatio,
  type SaliencyWeight,
  type SaliencyFrame,
  type SaliencyModel,
  type SaliencyPort,
  type Score,
} from "@pivoi/contracts";
import { loadStaticModel } from "./onnx.ts";
import { channels, createFrameComparator, decodeRaster } from "./raster.ts";
import { detectAnomalies } from "./styles.ts";

export { createFrameComparator };

const dwellGraceSec = 0.35;
const habituationRate = 0.7;
const habituationFloor = 0.25;
const maxStepSec = 1.5;
const noveltyChangeThreshold = 0.02;

async function analyze(
  bundle: CaptureBundle,
  signal: AbortSignal,
  model?: Awaited<ReturnType<typeof loadStaticModel>>,
  attentionDecay = false,
): Promise<SaliencyFrame[]> {
  type Decoded = Awaited<ReturnType<typeof decodeRaster>>;
  const prepared: {
    frame: CaptureBundle["frames"][number];
    prior: CaptureBundle["frames"][number] | undefined;
    raster: Decoded;
    activity: ReturnType<typeof channels>;
    hadPrior: boolean;
    staticReferenceFrame: FrameId | null;
  }[] = [];
  const keyframes: { frame: CaptureBundle["frames"][number]; grid: { columns: number; rows: number } }[] = [];
  let previousRaster: Decoded | undefined;
  let reference: { raster: Decoded; frame: FrameId } | undefined;

  for (const [index, frame] of bundle.frames.entries()) {
    signal.throwIfAborted();
    const prior = bundle.frames[index - 1];
    const shifts = bundle.events.filter(
      (event): event is LayoutShift =>
        event.kind === "LAYOUT_SHIFT" &&
        !event.hadRecentInput &&
        event.timestampMs > (prior?.timestampMs ?? -1) &&
        event.timestampMs <= frame.timestampMs,
    );
    const raster = await decodeRaster(frame, bundle.viewport);
    const activity = channels(raster, previousRaster, shifts, bundle.viewport);
    let staticReferenceFrame: FrameId | null = null;
    if (model && activity.staticPeak >= 0.014) {
      const change =
        reference && reference.raster !== previousRaster
          ? channels(raster, reference.raster, [], bundle.viewport)
          : activity;
      if (!reference || shifts.length || change.change > 0.012 || change.motionPeak > 0.35) {
        reference = { raster, frame: frame.id };
        keyframes.push({ frame, grid: { columns: raster.columns, rows: raster.rows } });
      }
      staticReferenceFrame = reference.frame;
    }
    prepared.push({ frame, prior, raster, activity, hadPrior: previousRaster !== undefined, staticReferenceFrame });
    previousRaster = raster;
  }

  const staticMaps = new Map<FrameId, SaliencyWeight[]>();
  if (model && keyframes.length) {
    const predicted = await model.predictBatch(keyframes, signal);
    for (const [index, keyframe] of keyframes.entries()) {
      const map = predicted[index];
      if (map) staticMaps.set(keyframe.frame.id, map);
    }
  }

  const saliency: SaliencyFrame[] = [];
  const seenStatic = new Map<string, Score>();
  let exposure: Float64Array | undefined;
  let previousMix: readonly NormalizedRatio[] | undefined;
  let previousHadContent = false;
  for (const [index, item] of prepared.entries()) {
    signal.throwIfAborted();
    const staticMap = (item.staticReferenceFrame !== null ? staticMaps.get(item.staticReferenceFrame) : undefined)
      ?? item.activity.staticValues;
    const cells = item.raster.columns * item.raster.rows;
    if (!exposure || exposure.length !== cells) exposure = new Float64Array(cells);
    const hasContent = item.activity.staticPeak >= 0.014;
    if (attentionDecay && item.prior && previousMix && previousHadContent && hasContent) {
      const dtSec = Math.min(maxStepSec, Math.max(0, (item.frame.timestampMs - item.prior.timestampMs) / 1000));
      let prevPeak = 0;
      for (const value of previousMix) prevPeak = Math.max(prevPeak, value);
      if (prevPeak > 0) {
        for (let i = 0; i < cells; i++) {
          if ((item.activity.changeMap.values[i] ?? 0) >= noveltyChangeThreshold || (item.activity.shift[i] ?? 0) > 0) {
            exposure[i] = 0;
          } else {
            exposure[i] = (exposure[i] ?? 0) + dtSec * ((previousMix[i] ?? 0) / prevPeak);
          }
        }
      }
    } else if (!hasContent) {
      exposure.fill(0);
    }
    const effectiveStatic = attentionDecay && hasContent
      ? staticMap.map((value, i) => {
          const excess = Math.max(0, (exposure?.[i] ?? 0) - dwellGraceSec);
          if (excess === 0) return value;
          const factor = habituationFloor + (1 - habituationFloor) * Math.exp(-habituationRate * excess);
          return saliencyWeight(value * factor);
        })
      : staticMap;
    const mix = fuseSaliency([
      { values: effectiveStatic, weight: saliencyWeight(1) },
      { values: item.activity.motion, weight: saliencyWeight(item.hadPrior ? 0.43 : 0) },
      { values: item.activity.shift, weight: saliencyWeight(0.13) },
    ]);
    previousMix = mix;
    previousHadContent = hasContent;
    const sense = {
      frameId: item.frame.id,
      staticReferenceFrame: item.staticReferenceFrame,
      map: { columns: item.raster.columns, rows: item.raster.rows, values: mix },
      motionPeak: item.activity.motionPeak,
      staticPeak: item.activity.staticPeak,
      motionPoint: item.activity.motionPoint,
      change: item.activity.change,
      entropy: entropy(mix),
      ...(item.hadPrior ? { changeMap: item.activity.changeMap } : {}),
    };
    saliency.push({
      ...sense,
      anomalies: detectAnomalies(bundle, item.frame, item.prior, sense, saliency[index - 1], seenStatic),
    });
  }
  return saliency;
}

interface Options {
  kind: SaliencyModel;
  path: string | undefined;
  attentionDecay?: boolean;
  requireModel?: boolean;
}

export function createSaliencyEngine(options: Options): SaliencyPort {
  const attentionDecay = options.attentionDecay ?? false;
  let loaded: Promise<Awaited<ReturnType<typeof loadStaticModel>>> | undefined;

  async function resolveModel() {
    if (!options.path) {
      throw new Error(`Supply a local ${options.kind.toUpperCase()} ONNX graph to enable model inference.`);
    }
    if (!loaded) {
      const pending = loadStaticModel(options.path);
      loaded = pending;
      try {
        return await pending;
      } catch (error) {
        if (loaded === pending) loaded = undefined;
        throw error;
      }
    }
    return loaded;
  }

  return {
    async analyze(bundle, signal) {
      const degradations: AuditError[] = [];
      try {
        if (options.kind !== "heuristic") {
          try {
            const model = await resolveModel();
            return success({
              frames: await analyze(bundle, signal, model, attentionDecay),
              model: options.kind,
              degradations,
            });
          } catch (error) {
            signal.throwIfAborted();
            if (options.requireModel) return failure("SALIENCY_MODEL_UNAVAILABLE", errorMessage(error).slice(0, 500));
            degradations.push({
              code: "SALIENCY_MODEL_UNAVAILABLE",
              message: errorMessage(error).slice(0, 500),
            });
          }
        }
        return success({ frames: await analyze(bundle, signal, undefined, attentionDecay), model: "heuristic", degradations });
      } catch (error) {
        return failure(signal.aborted ? "AUDIT_DEADLINE" : "SALIENCY_FAILED", errorMessage(error));
      }
    },
    async close() {
      const pending = loaded;
      loaded = undefined;
      if (!pending) return;
      const [settled] = await Promise.allSettled([pending]);
      if (settled?.status === "fulfilled") await settled.value.close();
    },
  };
}
