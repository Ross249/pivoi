import * as z from "zod";
import { auditErrorSchema } from "./errors.ts";
import {
  cssSelectorSchema, faviconSchema, frameIdSchema, pixelSizeSchema, rectSchema, scoreSchema, timestampMs, timestampMsSchema,
  urlSchema, viewportSchema, type TimestampMs,
} from "./primitives.ts";

export const maxDomSkewMs = 50;
export const maxBufferedFrames = 64;
export const maxKeyframes = 15;
export const readyWindowMs = timestampMs(3000);
export const captureEndSchema = z.enum(["QUIET", "READY_WINDOW", "HARD_TIMEOUT"]);
export const framePhaseSchema = z.enum(["loading", "ready"]);
export const deviceSchema = z.enum(["desktop", "mobile"]);
export const throttleSchema = z.enum(["none", "4g"]);
const loadLimitSchema = timestampMsSchema.refine(value => value >= 500 && value <= 120_000, "Capture limit must be 500–120000 ms");

export const defaultCaptureTimeoutMs = timestampMs(60_000);

export function captureLimitMs(options: { timeoutMs?: TimestampMs | undefined }) {
  return options.timeoutMs ?? defaultCaptureTimeoutMs;
}

export const captureOptionsSchema = z.strictObject({
  url: urlSchema,
  viewport: viewportSchema,
  device: deviceSchema.optional(),
  throttle: throttleSchema,
  quietMs: timestampMsSchema.refine(value => value >= 100 && value <= 5000),
  timeoutMs: loadLimitSchema.optional(),
  maxWaitForFcpMs: timestampMsSchema.refine(value => value >= 100 && value <= 120_000, "FCP limit must be 100–120000 ms").optional(),
  wait: z.strictObject({ state: z.enum(["hidden", "visible"]), selector: cssSelectorSchema }).optional(),
}).refine(value => captureLimitMs(value) >= value.quietMs, "Capture limit must cover the quiet window");

export function captureFcpLimitMs(options: CaptureOptions) {
  const defaultMs = options.throttle === "4g" && options.timeoutMs === undefined ? 20_000 : 15_000;
  return timestampMs(Math.min(options.maxWaitForFcpMs ?? defaultMs, captureLimitMs(options)));
}

export const nodeRoleSchema = z.enum(["heading", "button", "link", "text", "image", "banner", "section", "skeleton", "other"]);
export const domTagSchema = z.string().max(64).regex(/^[a-z][a-z0-9._:-]*$/u);
export const domNodeSchema = z.strictObject({
  tag: domTagSchema.optional(),
  outOfFlow: z.literal(true).optional(),
  intrinsicSize: z.strictObject({ width: pixelSizeSchema, height: pixelSizeSchema }).optional(),
  hasExplicitAspectRatio: z.boolean().optional(),
  selector: cssSelectorSchema,
  label: z.string().max(160),
  fullLabel: z.string().max(2048).optional(),
  role: nodeRoleSchema,
  rect: rectSchema,
  depth: z.int().nonnegative(),
  semanticOwner: cssSelectorSchema.optional(),
  isOpaqueOverlay: z.boolean().optional(),
  interactive: z.boolean(),
  pendingHydration: z.boolean(),
  fontSize: pixelSizeSchema,
  color: z.string(),
  background: z.string(),
});
export const domSnapshotSchema = z.strictObject({
  id: z.int().positive(),
  timestampMs: timestampMsSchema,
  skewMs: timestampMsSchema.refine(value => value <= maxDomSkewMs),
  nodes: z.array(domNodeSchema).max(900),
});
export const frameSchema = z.strictObject({
  id: frameIdSchema,
  phase: framePhaseSchema.optional(),
  timestampMs: timestampMsSchema,
  png: z.base64().min(1),
  dom: domSnapshotSchema.nullable(),
  staleDom: z.boolean(),
  domSkewMs: timestampMsSchema.optional(),
}).refine(frame => frame.dom !== null
  ? !frame.staleDom && Math.abs(frame.timestampMs - frame.dom.timestampMs) <= frame.dom.skewMs + 1e-6
  : frame.staleDom, "DOM evidence must meet the skew bound or be absent and marked stale");

export const shiftSourceSchema = z.strictObject({
  selector: cssSelectorSchema.nullable(),
  previous: rectSchema,
  current: rectSchema,
});
export const captureEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("LAYOUT_SHIFT"), timestampMs: timestampMsSchema,
    score: scoreSchema, hadRecentInput: z.boolean(), sources: z.array(shiftSourceSchema).max(8) }),
  z.strictObject({ kind: z.literal("FONT_SWAP"), timestampMs: timestampMsSchema, families: z.array(z.string().max(120)).max(20) }),
  z.strictObject({ kind: z.literal("HYDRATED"), timestampMs: timestampMsSchema, selector: cssSelectorSchema,
    evidence: z.enum(["mark", "listener"]) }),
  z.strictObject({ kind: z.literal("FIRST_PAINT"), timestampMs: timestampMsSchema }),
  z.strictObject({ kind: z.literal("LONG_TASK"), timestampMs: timestampMsSchema, durationMs: timestampMsSchema }),
]);
export const captureBundleSchema = z.strictObject({
  url: urlSchema,
  favicon: faviconSchema.optional(),
  viewport: viewportSchema,
  frames: z.array(frameSchema).min(1).max(maxKeyframes),
  events: z.array(captureEventSchema).max(2048),
  ttiMs: timestampMsSchema,
  durationMs: timestampMsSchema,
  endedBy: captureEndSchema,
  readyAtMs: timestampMsSchema.optional(),
  degradations: z.array(auditErrorSchema),
}).refine(bundle => bundle.ttiMs <= bundle.durationMs
  && (bundle.readyAtMs === undefined ? bundle.endedBy !== "READY_WINDOW" : bundle.readyAtMs <= bundle.ttiMs)
  && bundle.frames.every((frame, index) => frame.timestampMs <= bundle.durationMs &&
    (index === 0 || frame.timestampMs > (bundle.frames[index - 1]?.timestampMs ?? -1) &&
      frame.id > (bundle.frames[index - 1]?.id ?? 0)))
  && bundle.events.every((event, index) => event.timestampMs <= bundle.durationMs &&
    (index === 0 || event.timestampMs >= (bundle.events[index - 1]?.timestampMs ?? -1))),
"Capture timestamps must be in-range and ordered");

export type CaptureOptions = z.infer<typeof captureOptionsSchema>;
export type DomNode = z.infer<typeof domNodeSchema>;
export type DomSnapshot = z.infer<typeof domSnapshotSchema>;
export type CapturedFrame = z.infer<typeof frameSchema>;
export type CaptureEvent = z.infer<typeof captureEventSchema>;
export type LayoutShift = Extract<CaptureEvent, { kind: "LAYOUT_SHIFT" }>;
export type CaptureBundle = z.infer<typeof captureBundleSchema>;
