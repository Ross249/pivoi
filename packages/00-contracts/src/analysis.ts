import * as z from "zod";
import { auditErrorSchema } from "./errors.ts";
import { captureEndSchema, captureEventSchema, deviceSchema, domSnapshotSchema, framePhaseSchema, maxKeyframes } from "./capture.ts";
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

export const schemaVersion = "pivoi-report/3";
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
export const arbiterModeSchema = z.enum(["off", "on", "replay"]);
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
  source: z.enum(["local", "live", "replay"]),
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
export const diagnosticFindingSchema = z.strictObject({
  id: z.string().min(1).max(1100),
  code: z.enum(["UNSIZED_MEDIA_SHIFT", "INJECTED_CONTENT_HIJACK", "FONT_REFLOW_SHIFT", "SKELETON_MISMATCH",
    "PERIPHERAL_ANIMATION_DISTRACTION", "HYDRATION_DEAD_GAZE"]),
  severity: z.enum(["critical", "warning", "info"]),
  frameId: frameIdSchema,
  timestampMs: timestampMsSchema,
  impactMetric: z.enum(["pCLS", "hijackCount", "focalDeadGazeMs", "churn", "TTFA"]),
  victimSelector: cssSelectorSchema.nullable(),
  culpritSelector: cssSelectorSchema.nullable(),
  title: z.string().min(1).max(120),
  explanation: z.string().min(1).max(512),
  remediation: z.string().min(1).max(512),
});
export type DiagnosticFinding = z.infer<typeof diagnosticFindingSchema>;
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
  observation: observationSchema,
  staticReferenceFrame: frameIdSchema.nullable(),
  entropy: scoreSchema,
  staleDom: z.boolean(),
  domSkewMs: timestampMsSchema.optional(),
  dom: domSnapshotSchema.nullable(),
  qualityFlags: z.array(z.enum(["bot-challenge", "single-candidate-fallback"])),
});
export const deviceReportSchema = z
  .strictObject({
    url: urlSchema,
    favicon: faviconSchema.optional(),
    viewport: viewportSchema,
    device: deviceSchema,
    durationMs: timestampMsSchema,
    ttiMs: timestampMsSchema,
    captureEnd: captureEndSchema,
    readyAtMs: timestampMsSchema.optional(),
    mode: arbiterModeSchema,
    saliencyModel: z.enum(["sum", "heuristic"]),
    modelId: z.string().min(1),
    frames: z.array(reportFrameSchema).min(1).max(15),
    captureEvents: z.array(captureEventSchema).max(2048),
    shifts: z.array(shiftAttributionSchema),
    hijacks: z.array(hijackSchema),
    anomalies: z.array(anomalySchema),
    findings: z.array(diagnosticFindingSchema).max(maxKeyframes * diagnosticFindingSchema.shape.code.options.length),
    metrics: metricsSchema,
    degradations: z.array(auditErrorSchema),
  })
  .refine(
    (report) =>
      report.metrics.hijackCount === report.hijacks.length &&
      report.metrics.entropy.length === report.frames.length &&
      new Set(report.findings.map(finding => finding.id)).size === report.findings.length &&
      report.findings.every(finding => finding.timestampMs <= report.durationMs &&
        report.frames.some(frame => frame.frameId === finding.frameId)) &&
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
export type DeviceReport = z.infer<typeof deviceReportSchema>;

const deviceSummaryMetricsSchema = metricsSchema.omit({ entropy: true });
export const deviceSummarySchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    url: urlSchema,
    viewport: viewportSchema,
    durationMs: timestampMsSchema,
    ttiMs: timestampMsSchema,
    captureEnd: captureEndSchema,
    metrics: deviceSummaryMetricsSchema,
  }),
  z.strictObject({
    status: z.literal("error"),
    error: auditErrorSchema,
  }),
]);
export const deviceReportEntrySchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    report: deviceReportSchema,
  }),
  z.strictObject({
    status: z.literal("error"),
    error: auditErrorSchema,
  }),
]);
export const auditReportSchema = z
  .strictObject({
    schemaVersion: z.literal(schemaVersion),
    summary: z.strictObject({
      desktop: deviceSummarySchema.optional(),
      mobile: deviceSummarySchema.optional(),
    }),
    devices: z.strictObject({
      desktop: deviceReportEntrySchema.optional(),
      mobile: deviceReportEntrySchema.optional(),
    }),
  })
  .refine(
    (audit) => {
      if (!audit.devices.desktop && !audit.devices.mobile) return false;
      return (["desktop", "mobile"] as const).every(device => {
        const summary = audit.summary[device], entry = audit.devices[device];
        if (!summary || !entry) return summary === undefined && entry === undefined;
        if (summary.status === "error" && entry.status === "error") {
          return JSON.stringify(summary.error) === JSON.stringify(entry.error);
        }
        if (summary.status !== "ok" || entry.status !== "ok") return false;
        const { report } = entry;
        const { entropy: _entropy, ...metrics } = report.metrics;
        return report.device === device && summary.url === report.url &&
          summary.viewport.width === report.viewport.width && summary.viewport.height === report.viewport.height &&
          summary.durationMs === report.durationMs && summary.ttiMs === report.ttiMs &&
          summary.captureEnd === report.captureEnd && JSON.stringify(summary.metrics) === JSON.stringify(metrics);
      });
    },
    "Audit summary must agree with its nonempty device entries",
  );

export type DeviceSummary = z.infer<typeof deviceSummarySchema>;
export type DeviceReportEntry = z.infer<typeof deviceReportEntrySchema>;
export type AuditReport = z.infer<typeof auditReportSchema>;

export function createAuditReport(devices: AuditReport["devices"]): AuditReport {
  const summary: AuditReport["summary"] = {};
  for (const device of ["desktop", "mobile"] as const) {
    const entry = devices[device];
    if (!entry) continue;
    if (entry.status === "error") summary[device] = entry;
    else {
      const { url, viewport, durationMs, ttiMs, captureEnd } = entry.report;
      const { entropy: _entropy, ...metrics } = entry.report.metrics;
      summary[device] = { status: "ok", url, viewport, durationMs, ttiMs, captureEnd, metrics };
    }
  }
  return auditReportSchema.parse({ schemaVersion, devices, summary });
}

export const cassetteSchema = z.strictObject({
  schemaVersion: z.literal(arbiterSchemaVersion),
  modelId: z.string().min(1),
  state: arbiterStateSchema,
  choice: arbiterChoiceSchema,
  origin: z.enum(["live", "fixture-mock"]),
});
export type Cassette = z.infer<typeof cassetteSchema>;
