import * as z from "zod";

export const auditErrorCodeSchema = z.enum([
  "INVALID_INPUT",
  "CAPTURE_FAILED",
  "TARGET_GONE",
  "CAPTURE_HARD_TIMEOUT",
  "DOM_SNAPSHOT_UNAVAILABLE",
  "DOM_SNAPSHOT_STALE",
  "CAPTURE_BACKPRESSURE",
  "CAPTURE_RESOURCE_ERROR",
  "CAPTURE_PROBE_OVERFLOW",
  "SCREENCAST_TIMESTAMP_UNAVAILABLE",
  "CAPTURE_CASSETTE_MISS",
  "CAPTURE_CASSETTE_INVALID",
  "CAPTURE_CASSETTE_WRITE_FAILED",
  "SHIFT_ATTRIBUTION_MISSING",
  "SALIENCY_MODEL_UNAVAILABLE",
  "SALIENCY_FAILED",
  "JEV_UNAVAILABLE_LOCAL_FALLBACK",
  "JEV_TIMEOUT_FALLBACK_USED",
  "JEV_CASSETTE_MISS",
  "JEV_CASSETTE_INVALID",
  "JEV_CASSETTE_WRITE_FAILED",
  "JEV_INVALID_RESPONSE",
  "AUDIT_DEADLINE",
  "CONTRACT_INVALID",
  "REPORT_WRITE_FAILED",
]);

export const auditErrorSchema = z.strictObject({
  code: auditErrorCodeSchema,
  message: z.string().min(1),
});
export type AuditError = z.infer<typeof auditErrorSchema>;
export type Result<T> = { ok: true; value: T } | { ok: false; error: AuditError };

export function success<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function failure<T>(code: AuditError["code"], message: string): Result<T> {
  return { ok: false, error: { code, message } };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
