import * as z from "zod";
import { diagnosticFindingSchema, metricsSchema } from "./analysis.ts";
import { deviceSchema, throttleSchema } from "./capture.ts";
import { auditErrorCodeSchema } from "./errors.ts";
import { countSchema, cssSelectorSchema, frameIdSchema, scoreSchema, urlSchema } from "./primitives.ts";

const compactErrorSchema = z.strictObject({ code: auditErrorCodeSchema, message: z.string().max(220) });
const compactDeviceSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    metrics: metricsSchema.pick({
      pCLS: true, rawCLS: true, TTFA: true, AHI: true, churn: true, hijackCount: true, focalDeadGazeMs: true,
    }),
  }),
  z.strictObject({ status: z.literal("error"), error: compactErrorSchema }),
]);

export const auditSummarySchema = z.strictObject({
  schemaVersion: z.literal("pivoi-summary/1"),
  url: urlSchema,
  reportPath: z.string().min(1),
  filmstripPath: z.string().min(1).optional(),
  reportJsonPath: z.string().min(1).optional(),
  devices: z.strictObject({ desktop: compactDeviceSchema.optional(), mobile: compactDeviceSchema.optional() }),
  budgetFailures: z.array(z.strictObject({
    device: deviceSchema, metric: z.enum(["pCLS", "TTFA", "hijackCount", "churn"]),
    value: scoreSchema.nullable(), limit: scoreSchema,
  })).max(8),
  degradations: z.array(z.strictObject({ device: deviceSchema, code: auditErrorCodeSchema, count: countSchema })),
  findingCount: countSchema,
  findings: z.array(diagnosticFindingSchema.pick({
    code: true, severity: true, frameId: true, culpritSelector: true, victimSelector: true, remediation: true,
  }).extend({ device: deviceSchema })).max(5),
});

export type AuditSummary = z.infer<typeof auditSummarySchema>;

const pathSchema = z.string().min(1).max(4096);
export const mcpAuditInputSchema = z.strictObject({
  url: z.string().min(1).max(4096),
  device: z.enum(["desktop", "mobile", "both"]).optional(),
  throttle: throttleSchema.optional(),
  waitFor: cssSelectorSchema.optional(),
  waitHidden: cssSelectorSchema.optional(),
  maxPcls: z.number().nonnegative().optional(),
  maxTtfa: z.number().nonnegative().optional(),
  maxHijacks: z.int().nonnegative().optional(),
  maxChurn: z.number().nonnegative().optional(),
});
export const mcpDiffInputSchema = z.strictObject({ baselinePath: pathSchema, currentPath: pathSchema });
export const mcpInspectFrameInputSchema = z.strictObject({
  reportPath: pathSchema, device: deviceSchema, frameId: frameIdSchema,
});
