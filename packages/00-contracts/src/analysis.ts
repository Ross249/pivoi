import * as z from "zod";
import { auditErrorSchema } from "./errors.ts";
import { captureEndSchema, captureEventSchema, deviceSchema, domSnapshotSchema, framePhaseSchema } from "./capture.ts";
import {
  changeMapSchema,
  countSchema,
  cssSelectorSchema,
  frameIdSchema,
  normalizedRatioSchema,
  pixelSizeSchema,
  pointSchema,
  rectSchema,
  saliencyMapSchema,
  scoreSchema,
  timestampMsSchema,
  faviconSchema,
  urlSchema,
  viewportSchema,
} from "./primitives.ts";
import { nodeRoleSchema } from "./capture.ts";

export const schemaVersion = "pivoi-report/1";
export const arbiterSchemaVersion = "pivoi-jev/5";
export const visualChangeSchema = z.strictObject({
  mean: normalizedRatioSchema,
  peak: normalizedRatioSchema,
  share: normalizedRatioSchema,
  changedArea: normalizedRatioSchema,
});
export const observationSchema = z.strictObject({
  beforeBlank: z.boolean(),
  change: normalizedRatioSchema,
  peak: normalizedRatioSchema,
});
export const candidateFocusSchema = z.strictObject({
  frameId: frameIdSchema,
  selector: cssSelectorSchema.nullable(),
  label: z.string().min(1).max(160),
  fullLabel: z.string().max(2048).optional(),
  role: nodeRoleSchema,
  rect: rectSchema,
  prevRect: rectSchema.optional(),
  isOpaqueOverlay: z.boolean().optional(),
  point: pointSchema,
  saliency: normalizedRatioSchema,
  motion: normalizedRatioSchema,
  visualChange: visualChangeSchema.optional(),
  interactive: z.boolean(),
  pendingHydration: z.boolean(),
});
export const anomalyCodeSchema = z.enum([
  "FONT_SWAP",
  "SKELETON_TOPOLOGY_MISMATCH",
  "PERIPHERAL_MOTION_DISTRACTION",
  "SECTION_SPACING_DISCONTINUITY",
  "SECTION_COLOR_DISCONTINUITY",
]);
export const anomalySchema = z.strictObject({
  code: anomalyCodeSchema,
  frameId: frameIdSchema,
  timestampMs: timestampMsSchema,
  selector: cssSelectorSchema.nullable(),
  magnitude: scoreSchema,
});
export const saliencyFrameSchema = z.strictObject({
  frameId: frameIdSchema,
  map: saliencyMapSchema,
  motionPeak: normalizedRatioSchema,
  staticPeak: normalizedRatioSchema,
  staticReferenceFrame: frameIdSchema.nullable().optional(),
  change: normalizedRatioSchema,
  changeMap: changeMapSchema.optional(),
  motionPoint: pointSchema.nullable(),
  entropy: scoreSchema,
  anomalies: z.array(anomalySchema),
});
export const arbiterModeSchema = z.enum(["live", "replay", "offline"]);
export const attributionSchema = z.enum([
  "NORMAL",
  "CLS_HIJACK",
  "PERIPHERAL_MOTION_DISTRACTION",
  "SKELETON_TOPOLOGY_MISMATCH",
]);
export const arbiterChoiceSchema = z
  .strictObject({
    index: z.int().min(0).max(7).nullable(),
    confidence: normalizedRatioSchema,
    probabilities: z.array(normalizedRatioSchema).min(1).max(9),
    attribution: attributionSchema,
    tokens: countSchema.nullable(),
  })
  .refine(
    (choice) => Math.abs(choice.probabilities.reduce((sum, value) => sum + value, 0) - 1) < 1e-6,
    "Expected calibrated choice probabilities",
  );
const quantizedRatioSchema = normalizedRatioSchema.refine(
  (value) => [0, 0.25, 0.5, 0.75, 1].includes(value),
  "Expected a measured change level",
);
const quantizedVisualChangeSchema = z.strictObject({
  mean: quantizedRatioSchema,
  peak: quantizedRatioSchema,
  share: quantizedRatioSchema,
  changedArea: quantizedRatioSchema,
});
const quantizedObservationSchema = z.strictObject({
  beforeBlank: z.boolean(),
  change: quantizedRatioSchema,
  peak: quantizedRatioSchema,
});
export const arbiterStateSchema = z.strictObject({
  priorFocus: z.strictObject({
    label: z.string().min(1).max(90),
    role: nodeRoleSchema,
    currentIndex: z.int().min(0).max(7).nullable(),
    stationary: z.boolean(),
  }).optional(),
  candidates: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(90),
        role: nodeRoleSchema,
        position: z.enum(["center", "edge"]),
        weight: z.enum(["strong", "moderate", "weak"]),
        motion: z.boolean(),
        interactive: z.boolean(),
        box: z
          .tuple([normalizedRatioSchema, normalizedRatioSchema, normalizedRatioSchema, normalizedRatioSchema])
          .optional(),
        saliency: normalizedRatioSchema.optional(),
        visualChange: quantizedVisualChangeSchema.optional(),
        displacement: quantizedRatioSchema.optional(),
        overlay: z.boolean().optional(),
      }),
    )
    .max(8),
  transition: z.enum(["initial", "steady", "layout", "motion", "skeleton"]),
  observation: quantizedObservationSchema.optional(),
});
export const focusFrameSchema = z.strictObject({
  frameId: frameIdSchema,
  timestampMs: timestampMsSchema,
  focus: candidateFocusSchema.nullable(),
  candidates: z.array(candidateFocusSchema).max(8),
  confidence: normalizedRatioSchema,
  source: z.enum(["local", "rule", "live", "replay"]),
  attribution: attributionSchema,
});
export const shiftAttributionSchema = z.strictObject({
  timestampMs: timestampMsSchema,
  before: frameIdSchema,
  after: frameIdSchema,
  weighted: scoreSchema,
});
export const hijackSchema = z.strictObject({
  timestampMs: timestampMsSchema,
  frameId: frameIdSchema,
  selector: cssSelectorSchema.nullable(),
  category: attributionSchema.exclude(["NORMAL"]),
  distance: pixelSizeSchema,
});
export const metricsSchema = z.strictObject({
  pCLS: scoreSchema,
  rawCLS: scoreSchema,
  TTFA: timestampMsSchema.nullable(),
  AHI: normalizedRatioSchema,
  churn: scoreSchema,
  closedLoopDistance: pixelSizeSchema,
  hijackCount: countSchema,
  focalDeadGazeMs: timestampMsSchema,
  focalDeadGazeSelector: cssSelectorSchema.nullable(),
  entropy: z.array(
    z.strictObject({ frameId: frameIdSchema, timestampMs: timestampMsSchema, bits: scoreSchema }),
  ),
});
export const reportFrameSchema = z.strictObject({
  ...focusFrameSchema.shape,
  phase: framePhaseSchema.optional(),
  screenshot: z.base64().min(1),
  map: saliencyMapSchema,
  pixelChange: normalizedRatioSchema,
  motionPeak: normalizedRatioSchema,
  staticPeak: normalizedRatioSchema,
  observation: observationSchema.optional(),
  staticReferenceFrame: frameIdSchema.nullable().optional(),
  entropy: scoreSchema,
  staleDom: z.boolean(),
  domSkewMs: timestampMsSchema.optional(),
  dom: domSnapshotSchema.nullable().optional(),
  qualityFlags: z.array(z.enum(["bot-challenge", "single-candidate-fallback"])).optional(),
});
export const auditReportSchema = z
  .strictObject({
    schemaVersion: z.literal(schemaVersion),
    url: urlSchema,
    favicon: faviconSchema.optional(),
    viewport: viewportSchema,
    device: deviceSchema.optional(),
    durationMs: timestampMsSchema,
    ttiMs: timestampMsSchema,
    captureEnd: captureEndSchema,
    readyAtMs: timestampMsSchema.optional(),
    mode: arbiterModeSchema,
    saliencyModel: z.enum(["sum", "umsi", "heuristic"]),
    modelId: z.string().min(1),
    frames: z.array(reportFrameSchema).min(1).max(15),
    captureEvents: z.array(captureEventSchema).max(2048),
    shifts: z.array(shiftAttributionSchema),
    hijacks: z.array(hijackSchema),
    anomalies: z.array(anomalySchema),
    metrics: metricsSchema,
    degradations: z.array(auditErrorSchema),
  })
  .refine(
    (report) =>
      report.metrics.hijackCount === report.hijacks.length &&
      report.metrics.entropy.length === report.frames.length &&
      report.ttiMs <= report.durationMs &&
      report.metrics.pCLS <= report.metrics.rawCLS + 1e-9 &&
      report.frames.every(
        (frame, index) =>
          frame.frameId === report.metrics.entropy[index]?.frameId &&
          frame.timestampMs === report.metrics.entropy[index]?.timestampMs &&
          frame.timestampMs <= report.durationMs &&
          (index === 0 || frame.timestampMs > (report.frames[index - 1]?.timestampMs ?? -1)),
      ),
    "Report evidence and metrics must agree",
  );

export type CandidateFocus = z.infer<typeof candidateFocusSchema>;
export type VisualChange = z.infer<typeof visualChangeSchema>;
export type Observation = z.infer<typeof observationSchema>;
export type SaliencyFrame = z.infer<typeof saliencyFrameSchema>;
export type Anomaly = z.infer<typeof anomalySchema>;
export type ArbiterMode = z.infer<typeof arbiterModeSchema>;
export type ArbiterState = z.infer<typeof arbiterStateSchema>;
export type ArbiterChoice = z.infer<typeof arbiterChoiceSchema>;
export type FocusFrame = z.infer<typeof focusFrameSchema>;
export type Hijack = z.infer<typeof hijackSchema>;
export type ShiftAttribution = z.infer<typeof shiftAttributionSchema>;
export type TimeSeriesMetrics = z.infer<typeof metricsSchema>;
export type AuditReport = z.infer<typeof auditReportSchema>;

export const cassetteSchema = z.strictObject({
  schemaVersion: z.literal(arbiterSchemaVersion),
  modelId: z.string().min(1),
  state: arbiterStateSchema,
  choice: arbiterChoiceSchema,
  origin: z.enum(["live", "fixture-mock"]),
});
export type Cassette = z.infer<typeof cassetteSchema>;
