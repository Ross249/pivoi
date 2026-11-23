import { entropy, fuseSaliency } from "@peek/core-math";
import {
  errorMessage,
  failure,
  saliencyWeight,
  success,
  type AuditError,
  type CaptureBundle,
  type LayoutShift,
  type FrameId,
  type SaliencyWeight,
  type SaliencyFrame,
  type SaliencyModel,
  type SaliencyPort,
  type Score,
} from "@peek/contracts";
import { loadStaticModel } from "./onnx.ts";
import { channels, createFrameComparator, decodeRaster } from "./raster.ts";
import { detectAnomalies } from "./styles.ts";

export { createFrameComparator };

async function analyze(
  bundle: CaptureBundle,
  signal: AbortSignal,
  model?: Awaited<ReturnType<typeof loadStaticModel>>,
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
  for (const [index, item] of prepared.entries()) {
    signal.throwIfAborted();
    const staticMap = (item.staticReferenceFrame !== null ? staticMaps.get(item.staticReferenceFrame) : undefined)
      ?? item.activity.staticValues;
    const mix = fuseSaliency([
      { values: staticMap, weight: saliencyWeight(1) },
      { values: item.activity.motion, weight: saliencyWeight(item.hadPrior ? 0.43 : 0) },
      { values: item.activity.shift, weight: saliencyWeight(0.13) },
    ]);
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
}

export function createSaliencyEngine(options: Options): SaliencyPort {
  return {
    async analyze(bundle, signal) {
      const degradations: AuditError[] = [];
      try {
        if (options.kind !== "heuristic") {
          try {
            if (!options.path)
              throw Error(
                `Supply a local ${options.kind.toUpperCase()} ONNX graph to enable model inference.`,
              );
            const model = await loadStaticModel(options.path, options.kind);
            try {
              return success({
                frames: await analyze(bundle, signal, model),
                model: options.kind,
                degradations,
              });
            } finally {
              await model.close();
            }
          } catch (error) {
            signal.throwIfAborted();
            degradations.push({
              code: "SALIENCY_MODEL_UNAVAILABLE",
              message: errorMessage(error).slice(0, 500),
            });
          }
        }
        return success({ frames: await analyze(bundle, signal), model: "heuristic", degradations });
      } catch (error) {
        return failure(signal.aborted ? "AUDIT_DEADLINE" : "SALIENCY_FAILED", errorMessage(error));
      }
    },
  };
}
