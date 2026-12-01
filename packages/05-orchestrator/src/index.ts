import {
  deviceReportSchema,
  count,
  errorMessage,
  normalizedRatio,
  success,
  timestampMs,
  type ArbiterMode,
  type ArbiterPort,
  type ArbiterState,
  type AuditError,
  type AuditProgress,
  type DeviceReport,
  type Anomaly,
  type CaptureEvent,
  type CaptureOptions,
  type CapturePort,
  type Clock,
  type FocusFrame,
  type MathPort,
  type Result,
  type SaliencyPort,
  type TimestampMs,
  type TraceEntry,
} from "@pivoi/contracts";
import { CaptureProtocol } from "./protocol.ts";

export { CaptureProtocol } from "./protocol.ts";

interface Ports {
  capture: CapturePort;
  saliency: SaliencyPort;
  arbiter: ArbiterPort;
  math: MathPort;
  clock: Clock;
}

interface Run {
  report: Result<DeviceReport>;
  trace: TraceEntry[];
}

export function transitionFor(
  events: readonly CaptureEvent[],
  previous: TimestampMs | undefined,
  current: TimestampMs,
  anomalies: readonly Anomaly[],
): ArbiterState["transition"] {
  if (previous === undefined) return "initial";
  if (anomalies.some((event) => event.code === "SKELETON_TOPOLOGY_MISMATCH")) return "skeleton";
  if (
    events.some(
      (event) =>
        event.kind === "LAYOUT_SHIFT" &&
        !event.hadRecentInput &&
        event.score > 0.01 &&
        event.timestampMs >= previous &&
        event.timestampMs <= current,
    )
  )
    return "layout";
  if (anomalies.some((event) => event.code === "PERIPHERAL_MOTION_DISTRACTION")) return "motion";
  return "steady";
}

export async function runAudit(
  ports: Ports,
  options: CaptureOptions,
  mode: ArbiterMode,
  timeoutMs: TimestampMs,
  progress?: (event: AuditProgress) => void,
): Promise<Run> {
  const { clock } = ports;
  const started = clock.now();
  const now = () => timestampMs(clock.now() - started);
  const protocol = new CaptureProtocol();
  const controller = new AbortController();
  const stopDeadline = clock.after(timeoutMs, () => controller.abort("Audit hard deadline exceeded"));
  const abort = (error: AuditError): Run => {
    controller.abort(error.message);
    protocol.record("abort", now());
    return { report: { ok: false, error }, trace: protocol.trace };
  };

  try {
    protocol.record("begin", now());
    const capture = await ports.capture.capture(options, controller.signal, (notification) => {
      if (notification.action === "drain") protocol.record("drain", now());
      else protocol.record(notification.action, now(), notification.frame);
    }, progress);
    if (!capture.ok) return abort(capture.error);
    const bundle = capture.value;
    if (
      bundle.frames.length !== protocol.retained.size ||
      bundle.frames.some((frame) => !protocol.retained.has(frame.id))
    ) {
      return abort({ code: "CONTRACT_INVALID", message: "Capture bundle and retained trace frames differ." });
    }
    protocol.record("score", now());
    progress?.({ phase: "scoring", frames: count(bundle.frames.length), endedBy: bundle.endedBy });
    const saliency = await ports.saliency.analyze(bundle, controller.signal);
    if (!saliency.ok) return abort(saliency.error);
    const { frames } = saliency.value;
    if (
      frames.length !== bundle.frames.length ||
      frames.some((frame, index) => frame.frameId !== bundle.frames[index]?.id)
    ) {
      return abort({
        code: "CONTRACT_INVALID",
        message: "The saliency port omitted, duplicated, or reordered frames.",
      });
    }
    const grounded = frames.map(frame => ports.math.ground(bundle, frame));
    const choices: Array<FocusFrame | undefined> = [];
    const arbitrationErrors: AuditError[] = [];
    let failed: AuditError | undefined;
    let cursor = 0;

    const workers = Array.from({ length: Math.min(6, frames.length) }, async () => {
      while (!controller.signal.aborted) {
        const index = cursor++;
        const frame = frames[index],
          captured = bundle.frames[index],
          candidates = grounded[index];
        if (!frame || !captured || !candidates) return;
        const previousFocus = grounded[index - 1]?.[0];
        protocol.record("request", now(), frame.frameId);
        try {
          const result = await ports.arbiter.choose(
            {
              candidates,
              ...(previousFocus ? { previousFocus } : {}),
              viewport: bundle.viewport,
              observation: {
                beforeBlank: index === 0 || (frames[index - 1]?.staticPeak ?? 0) < 0.014,
                change: frame.change,
                peak: frame.motionPeak,
              },
              transition: transitionFor(
                bundle.events,
                bundle.frames[index - 1]?.timestampMs,
                captured.timestampMs,
                frame.anomalies,
              ),
              mode,
            },
            controller.signal,
          );
          if (!result.ok) {
            failed ??= result.error;
            controller.abort(failed.message);
            return;
          }
          const { choice, source, degradations } = result.value;
          arbitrationErrors.push(...degradations);
          if (choice.index !== null && !candidates[choice.index]) {
            failed ??= { code: "CONTRACT_INVALID", message: "Jev selected an unavailable candidate." };
            controller.abort(failed.message);
            return;
          }
          choices[index] = {
            frameId: frame.frameId,
            timestampMs: captured.timestampMs,
            focus: choice.index === null ? null : candidates[choice.index] ?? null,
            candidates,
            confidence: choice.index === null ? normalizedRatio(0) : choice.confidence,
            source,
            attribution: choice.attribution,
          };
        } catch (error) {
          failed ??= { code: "JEV_INVALID_RESPONSE", message: errorMessage(error) };
          controller.abort(failed.message);
        } finally {
          protocol.record("resolve", now(), frame.frameId);
        }
      }
    });
    const results = await Promise.allSettled(workers);
    const rejected = results.find((result) => result.status === "rejected");
    if (rejected) return abort({ code: "CONTRACT_INVALID", message: errorMessage(rejected.reason) });
    if (failed) return abort(failed);
    if (controller.signal.aborted)
      return abort({ code: "AUDIT_DEADLINE", message: String(controller.signal.reason) });
    const focus = choices.filter((choice): choice is FocusFrame => choice !== undefined);
    if (focus.length !== frames.length)
      return abort({ code: "CONTRACT_INVALID", message: "Focus timeline is incomplete." });
    const measured = ports.math.measure(bundle, frames, focus);
    const orphan = measured.degradations.find((error) => error.code === "SHIFT_ATTRIBUTION_MISSING");
    if (orphan) return abort(orphan);
    const allErrors = [
      ...bundle.degradations,
      ...saliency.value.degradations,
      ...arbitrationErrors,
      ...measured.degradations,
    ];
    const parsed = deviceReportSchema.safeParse({
      url: bundle.url,
      ...(bundle.favicon ? { favicon: bundle.favicon } : {}),
      viewport: bundle.viewport,
      durationMs: bundle.durationMs,
      device: options.device ?? "desktop",
      ttiMs: bundle.ttiMs,
      captureEnd: bundle.endedBy,
      ...(bundle.readyAtMs !== undefined ? { readyAtMs: bundle.readyAtMs } : {}),
      mode,
      saliencyModel: saliency.value.model,
      modelId: ports.arbiter.modelId,
      frames: bundle.frames.map((frame, index) => ({
        ...focus[index],
        ...(frame.phase ? { phase: frame.phase } : {}),
        screenshot: frame.png,
        map: frames[index]?.map,
        pixelChange: frames[index]?.change,
        motionPeak: frames[index]?.motionPeak,
        staticPeak: frames[index]?.staticPeak,
        entropy: frames[index]?.entropy,
        ...(frame.domSkewMs !== undefined ? { domSkewMs: frame.domSkewMs } : {}),
        dom: frame.dom,
        qualityFlags: ports.math.qualityFlags(
          (frame.dom?.nodes ?? []).map((node) => node.fullLabel ?? node.label),
          frame.staleDom,
          frame.domSkewMs,
          focus[index]?.candidates ?? [],
        ),
        staticReferenceFrame: frames[index]?.staticReferenceFrame ?? null,
        staleDom: frame.staleDom,
        observation: {
          beforeBlank: index === 0 || (frames[index - 1]?.staticPeak ?? 0) < 0.014,
          change: frames[index]?.change,
          peak: frames[index]?.motionPeak,
        },
      })),
      captureEvents: bundle.events,
      shifts: measured.shifts,
      hijacks: measured.hijacks,
      anomalies: measured.anomalies,
      metrics: measured.metrics,
      findings: measured.findings,
      degradations: [...new Map(allErrors.map((error) => [error.code, error])).values()].sort((a, b) =>
        a.code.localeCompare(b.code),
      ),
    });
    if (!parsed.success)
      return abort({
        code: "CONTRACT_INVALID",
        message: parsed.error.issues[0]?.message ?? "Invalid report",
      });
    protocol.record("complete", now());
    return { report: success(parsed.data), trace: protocol.trace };
  } catch (error) {
    return abort({
      code: controller.signal.aborted ? "AUDIT_DEADLINE" : "CONTRACT_INVALID",
      message: errorMessage(error),
    });
  } finally {
    stopDeadline();
  }
}
