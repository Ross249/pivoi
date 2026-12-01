import * as z from "zod";
import type {
  Anomaly,
  ArbiterChoice,
  ArbiterMode,
  ArbiterState,
  DeviceReport,
  DiagnosticFinding,
  CandidateFocus,
  FocusFrame,
  Hijack,
  Observation,
  SaliencyFrame,
  ShiftAttribution,
  TimeSeriesMetrics,
} from "./analysis.ts";
import type { CaptureBundle, CaptureOptions, CapturedFrame } from "./capture.ts";
import type { AuditError, Result } from "./errors.ts";
import {
  countSchema,
  frameIdSchema,
  timestampMsSchema,
  type Count,
  type NormalizedRatio,
  type TimestampMs,
  type Viewport,
} from "./primitives.ts";

export const phaseSchema = z.enum(["INIT", "CAPTURING", "DRAINING", "SCORING", "DONE", "ABORTED"]);
export const actionSchema = z.enum([
  "begin",
  "frame",
  "drop",
  "drain",
  "score",
  "request",
  "resolve",
  "complete",
  "abort",
]);
export const traceEntrySchema = z.strictObject({
  phase: phaseSchema,
  action: actionSchema,
  timestampMs: timestampMsSchema,
  frameId: frameIdSchema.nullable(),
  frameTimestampMs: timestampMsSchema.nullable(),
  domTimestampMs: timestampMsSchema.nullable(),
  staleDom: z.boolean(),
  buffered: countSchema,
});
export type Phase = z.infer<typeof phaseSchema>;
export type TraceEntry = z.infer<typeof traceEntrySchema>;

export interface Clock {
  now(): TimestampMs;
  after(duration: TimestampMs, callback: () => void): () => void;
}
export type CaptureNotification = { action: "frame" | "drop"; frame: CapturedFrame } | { action: "drain" };
export type CaptureProgress = {
  phase: "capturing" | "loading" | "ready";
  elapsedMs: TimestampMs;
  limitMs: TimestampMs;
  overlay: boolean;
  assets: Count;
};
export type AuditProgress = CaptureProgress | { phase: "scoring"; frames: Count; endedBy: CaptureBundle["endedBy"] };
export type FrameDelta = (
  previousPng: string,
  currentPng: string,
  viewport: Viewport,
) => Promise<{ mean: NormalizedRatio; peak: NormalizedRatio }>;
export interface CapturePort {
  capture(
    options: CaptureOptions,
    signal: AbortSignal,
    notify: (notification: CaptureNotification) => void,
    progress?: (event: CaptureProgress) => void,
  ): Promise<Result<CaptureBundle>>;
}
export type SaliencyModel = DeviceReport["saliencyModel"];
export interface SaliencyResult {
  frames: SaliencyFrame[];
  model: SaliencyModel;
  degradations: AuditError[];
}
export interface SaliencyPort {
  analyze(bundle: CaptureBundle, signal: AbortSignal): Promise<Result<SaliencyResult>>;
  close?(): Promise<void>;
}
export interface ArbiterInput {
  candidates: readonly CandidateFocus[];
  previousFocus?: CandidateFocus;
  viewport: Viewport;
  transition: ArbiterState["transition"];
  mode: ArbiterMode;
  observation?: Observation;
}
export interface ArbiterOutput {
  choice: ArbiterChoice;
  source: FocusFrame["source"];
  degradations: AuditError[];
}
export interface ArbiterPort {
  readonly modelId: string;
  choose(input: ArbiterInput, signal: AbortSignal): Promise<Result<ArbiterOutput>>;
}
export interface MetricResult {
  findings: DiagnosticFinding[];
  metrics: TimeSeriesMetrics;
  hijacks: Hijack[];
  shifts: ShiftAttribution[];
  anomalies: Anomaly[];
  degradations: AuditError[];
}
export interface MathPort {
  qualityFlags(
    labels: readonly string[],
    stale: boolean,
    skew: TimestampMs | undefined,
    candidates: readonly CandidateFocus[],
  ): ("bot-challenge" | "single-candidate-fallback")[];
  ground(bundle: CaptureBundle, saliency: SaliencyFrame): CandidateFocus[];
  measure(
    bundle: CaptureBundle,
    saliency: readonly SaliencyFrame[],
    focus: readonly FocusFrame[],
  ): MetricResult;
}
