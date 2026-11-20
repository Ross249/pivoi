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
} from "@peek/contracts";
import { loadStaticModel } from "./onnx.ts";
import { channels, decodeRaster } from "./raster.ts";
import { detectAnomalies } from "./styles.ts";

async function analyze(
  bundle: CaptureBundle,
  signal: AbortSignal,
  model?: Awaited<ReturnType<typeof loadStaticModel>>,
): Promise<SaliencyFrame[]> {
  const saliency: SaliencyFrame[] = [];
  let previousRaster: Awaited<ReturnType<typeof decodeRaster>> | undefined;
  let reference:
    | { raster: Awaited<ReturnType<typeof decodeRaster>>; frame: FrameId; values: SaliencyWeight[] }
    | undefined;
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
    let staticMap = activity.staticValues;
    let staticReferenceFrame: FrameId | null = null;
    if (model && activity.staticPeak >= 0.014) {
      const change =
        reference && reference.raster !== previousRaster
          ? channels(raster, reference.raster, [], bundle.viewport)
          : activity;
      if (!reference || shifts.length || change.change > 0.002 || change.motionPeak > 0.1) {
        reference = { raster, frame: frame.id, values: await model.predict(frame, raster) };
      }
      staticMap = reference.values;
      staticReferenceFrame = reference.frame;
    }
    const mix = fuseSaliency([
      { values: staticMap, weight: saliencyWeight(1) },
      { values: activity.motion, weight: saliencyWeight(previousRaster ? 0.43 : 0) },
      { values: activity.shift, weight: saliencyWeight(0.13) },
    ]);
    const sense = {
      frameId: frame.id,
      staticReferenceFrame,
      map: { columns: raster.columns, rows: raster.rows, values: mix },
      motionPeak: activity.motionPeak,
      staticPeak: activity.staticPeak,
      motionPoint: activity.motionPoint,
      change: activity.change,
      entropy: entropy(mix),
      ...(previousRaster ? { changeMap: activity.changeMap } : {}),
    };
    saliency.push({ ...sense, anomalies: detectAnomalies(bundle, frame, prior, sense, saliency[index - 1]) });
    previousRaster = raster;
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
