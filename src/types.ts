export type Device = "desktop" | "mobile";
export type AnalyzerMode = "jev" | "heuristic";
export type NetworkMode = "public" | "local";
export type ReadyCondition = { type: "timeout" } | { type: "selector"; selector: string } | { type: "window-flag"; name: string };
export interface AuditConfig {
  url: string;
  /** Derived from scheme-less input by parseConfig; never trusted from request fields. */
  httpFallbackUrl?: string;
  device: Device;
  durationMs: number;
  intervalMs: number;
  topN: number;
  analyzer: AnalyzerMode;
  network?: NetworkMode;
  ready: ReadyCondition;
}
export interface Box { x: number; y: number; width: number; height: number }
export interface DomSource {
  id: string;
  name: string;
  selector: string;
  tag: string;
  bbox: Box;
  snippet?: string;
  snippetTruncated?: boolean;
  resourceSignature?: string;
  resourceUncertain?: boolean;
  points: { x: number; y: number }[];
}
export interface DomSourceMatch {
  sourceId: string;
  evidence: "direct" | "parent" | "hit-test" | "overlap";
  coverage: number;
}
export interface Region {
  id: string;
  type: "dom" | "visual-region";
  name: string;
  selector?: string;
  bbox: Box;
  tag?: string;
  text?: string;
  kind?: "text" | "control" | "media" | "surface" | "image-patch" | "color-boundary" | "pixel-change";
  parentId?: string;
  domSource?: DomSourceMatch;
  snippet?: string;
  snippetTruncated?: boolean;
  /** Observed DOM state at domTimestampMs; a running animation alone is not proof of pixel motion. */
  capture?: {
    visualSignature: string;
    resourceSignature?: string;
    resourceUncertain?: boolean;
    animation?: { running: boolean; count: number };
    mediaTime?: number;
  };
}
export type SalienceReason = "contrast" | "size" | "position" | "texture" | "motion" | "content" | "other";
export type AttentionEvidence = "appeared" | "pixels" | "dom-change" | "displacement" | "layout-shift" | "animation";
export interface AttentionLabel {
  frameId: string;
  regionId: string;
  name: string;
  type: Region["type"];
  bbox: Box;
  score: number;
  reason: SalienceReason;
  source: AnalyzerMode;
  localization?: "candidate" | "jev-box" | "jev-tile";
  localizationConfidence?: number;
  boundaryVerification?: { method: "jev-box" | "jev-tile"; model: string; presence: number; contrast: number; choiceConfidence?: number; choiceProbability?: number; choiceRank?: number; sourceFrameId?: string; sourceTimestampMs?: number };
  candidateBbox?: Box;
  tracking?: { mode: "held"; sourceFrameId: string; sourceTimestampMs: number; sourceRegionId?: string;
    /** Only fixed image evidence is available; this does not identify a current DOM node. */
    domEvidence?: "unavailable"; pixelReferenceFrameId?: string };
  attention?: { score: number; decay: number; unchangedMs: number; evidence: AttentionEvidence[]; selection?: "feature-coverage" };
}
export interface VisualChangeRegion {
  id: string;
  domSource?: DomSourceMatch;
  bbox: Box;
  changedPixels: number;
  meanDelta: number;
}
export interface ScoreRequestAttempt {
  id: string;
  ordinal: 1 | 2;
  startedAtEpochMs: number;
  settledAtEpochMs?: number;
  state: "pending" | "won" | "failed" | "cancelled";
}
export interface SampleFrame {
  id: string;
  timestampMs: number;
  capturedAtEpochMs?: number;
  screenshot: string;
  width: number;
  height: number;
  regions: Region[];
  domSources?: DomSource[];
  /** DOM geometry is retained only when matching this pre-image observation
   * and domTimestampMs after the image; the bracket is not atomic. */
  domBeforeTimestampMs?: number;
  /** The preceding frame's actual post-observation was shared as this precheck
   * only for adjacent, no-idle capture. No new precheck evaluation is implied. */
  domBeforeReusedFromFrameId?: string;
  domTimestampMs?: number;
  /** Distinguishes a completed empty bracket from missing evidence. Only a
   * timed-out postcheck with a valid precheck preserves its document identity. */
  domObservation?: { status: "complete"; documentTimeOrigin?: number }
    | { status: "unavailable"; reason: "postcheck-timeout"; documentTimeOrigin: number; beforeTimestampMs: number }
    | { status: "unavailable"; reason: "precheck-recovery" | "context-lost" | "observer-missing" | "document-changed" | "precheck-expired" };
  labels: AttentionLabel[];
  /** Actual bounded model batch, including scored candidates outside Top N. */
  scoreMeasurements?: AttentionLabel[];
  eventIds: string[];
  visualChange?: number;
  analysis?: "analyzed" | "tracked" | "skipped";
  /** Wall-clock lifecycle of a live model sample; screenshot time stays separate. */
  liveAnalysis?: {
    queuedAtEpochMs: number;
    startedAtEpochMs?: number;
    requestStartedAtEpochMs?: number;
    /** Initial scoring attempts only; localization requests are separate. */
    scoreRequests?: ScoreRequestAttempt[];
    winningScoreRequestId?: string;
    winningScoreRequestStartedAtEpochMs?: number;
    /** Raw validated Jev scores are visible while localization may still run. */
    scoresPublishedAtEpochMs?: number;
    completedAtEpochMs?: number;
    supersededAtEpochMs?: number;
    supersededByFrameId?: string;
    priority?: "scene-change";
    /** One per device, within the same three-priority budget. */
    priorityException?: "empty-window-emergency";
    state: "pending" | "analyzing" | "complete" | "coalesced" | "superseded" | "failed";
  };
  /** Explicit Jev judgment when candidate extraction found no localized target. */
  assessment?: { source: "jev"; model: string; state: "blank" | "content" | "uncertain"; blankConfidence: number };
  changes?: VisualChangeRegion[];
  diffResolution?: { width: number; height: number };
}
export interface CaptureEvent {
  id: string;
  type: "fcp" | "lcp" | "dom-content-loaded" | "load" | "layout-shift" | "mutation" | "ready" | "timeout" | "visual-change";
  timestampMs: number;
  value?: number;
  detail?: string;
  regionIds?: string[];
  hadRecentInput?: boolean;
}
export interface CaptureResult {
  frames: SampleFrame[];
  events: CaptureEvent[];
  finalUrl: string;
  durationMs: number;
  startedAtEpochMs?: number;
  completedAtEpochMs?: number;
  viewport: { width: number; height: number };
  readyReached: boolean;
  warnings: string[];
  deviceProfile?: { name: string; userAgent: string; isMobile: boolean; hasTouch: boolean; deviceScaleFactor: number };
  browser?: { channel: "chromium"; headless: true; version: string };
  httpStatus?: number;
  pageTitle?: string;
  pageAccess?: "ok" | "http-error" | "challenge";
}
export interface LabelTimeline {
  regionId: string;
  name: string;
  firstAppearanceMs: number;
  persistence: number;
  samples: { frameId: string; timestampMs: number; score: number; attentionScore?: number; tracking?: AttentionLabel["tracking"]; rank: number; bbox: Box }[];
}
export interface Diagnostic {
  type: "appearance" | "disappearance" | "reordering" | "displacement" | "prominence" | "competition" | "layout-correlation";
  timestampMs: number;
  regionIds: string[];
  detail: string;
}
export interface AttentionReport {
  cls: number;
  fcpMs?: number;
  lcpMs?: number;
  timelines: LabelTimeline[];
  diagnostics: Diagnostic[];
  analyzedFrames: number;
  model: string;
  notes: string[];
}
export interface Annotation {
  id: string;
  frameId: string;
  bbox: Box;
  note: string;
}
export interface Audit {
  id: string;
  createdAt: string;
  config: AuditConfig;
  status: "queued" | "recording" | "analyzing" | "complete" | "failed";
  progress: string;
  capture?: CaptureResult;
  report?: AttentionReport;
  annotations: Annotation[];
  error?: string;
  pairId?: string;
  pairedAuditId?: string;
}
export interface AuditPair {
  id: string;
  createdAt: string;
  audits: { desktop: Audit; mobile: Audit };
}
export type ProgressCallback = (message: string) => void;
