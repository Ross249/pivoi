import type { AuditStore } from "./store";
import type { Audit, AuditConfig, AttentionReport, CaptureResult, ProgressCallback, SampleFrame } from "./types";

export type FrameCallback = (frame: SampleFrame, capture: CaptureResult) => void;
export interface LiveAnalysisSession {
  push: FrameCallback;
  finish(capture: CaptureResult): Promise<AttentionReport>;
  cancel(): Promise<void>;
}
export interface AuditPipeline {
  capture(config: AuditConfig, directory: string, progress: ProgressCallback, onFrame?: FrameCallback): Promise<CaptureResult>;
  analyze(capture: CaptureResult, config: AuditConfig, directory: string, progress: ProgressCallback): Promise<AttentionReport>;
  beginLive?(config: AuditConfig, directory: string, update: (report: AttentionReport) => void): LiveAnalysisSession;
}

function checkAccess(capture: CaptureResult): void {
  if (capture.pageAccess === "challenge") throw new Error("The website presented an access challenge. The audit was stopped.");
  if (capture.pageAccess === "http-error" || (capture.httpStatus ?? 200) >= 400) throw new Error(`The website returned an HTTP error${capture.httpStatus ? ` (${capture.httpStatus})` : ""}. The audit was stopped.`);
}

/** One lifecycle for the server and CLI. Live callbacks never wait for disk or
 * model work; persistence coalesces updates behind at most one pending write. */
export async function runAudit(audit: Audit, store: AuditStore, pipeline: AuditPipeline, notify: (audit: Audit) => void = () => {}): Promise<void> {
  let live: LiveAnalysisSession | undefined;
  let outcome: { status: "complete" | "failed"; progress: string; error?: string } = { status: "complete", progress: "Analysis complete" };
  let accepting = true, dirty = false;
  let writing: Promise<void> | undefined, saveError: unknown;
  const persist = () => {
    if (writing || !accepting || saveError) return;
    writing = (async () => {
      while (dirty && accepting) { dirty = false; await store.save(audit); }
    })().catch(error => { saveError = error; }).finally(() => {
      writing = undefined;
      if (dirty && accepting && !saveError) persist();
    });
  };
  const publish = () => {
    if (!accepting) return;
    notify(audit);
    dirty = true;
    persist();
  };
  const progress: ProgressCallback = message => { if (accepting) { audit.progress = message; publish(); } };
  try {
    audit.status = "recording";
    audit.progress = "Opening a fresh browser session…";
    await store.save(audit);
    const directory = store.path(audit.id);
    live = pipeline.beginLive?.(audit.config, directory, report => {
      if (!accepting) return;
      audit.report = report;
      audit.progress = `${audit.status === "recording" ? "Recording + analyzing live" : "Finishing live analysis"} · ${report.analyzedFrames} samples analyzed`;
      publish();
    });
    audit.capture = await pipeline.capture(audit.config, directory, progress, live ? (frame, capture) => {
      if (!accepting) return;
      audit.capture = capture;
      checkAccess(capture);
      live!.push(frame, capture);
      publish();
    } : undefined);
    checkAccess(audit.capture);
    audit.status = "analyzing";
    progress(live ? "Capture finished · waiting for the latest live sample…" : audit.config.analyzer === "jev" ? "Scoring visual regions with Jev…" : "Computing heuristic preview…");
    audit.report = live ? await live.finish(audit.capture) : await pipeline.analyze(audit.capture, audit.config, directory, progress);
    if (saveError) throw new Error("Could not save live progress. Check disk access and free space.");
  } catch (error) {
    accepting = false;
    await live?.cancel().catch(() => {});
    let message = error instanceof Error ? error.message : "Unexpected analysis error";
    if (process.env.JEV_API_KEY) message = message.split(process.env.JEV_API_KEY).join("[redacted]");
    outcome = { status: "failed", progress: "Analysis failed", error: message };
  }
  accepting = false;
  await writing;
  if (saveError) outcome = { status: "failed", progress: "Analysis failed", error: "Could not save live progress. Check disk access and free space." };
  // Keep the shared audit nonterminal until older writes have drained and the
  // terminal snapshot commits. Otherwise annotations could race a stale save.
  const terminal: Audit = { ...audit, ...outcome };
  if (outcome.status === "failed") delete terminal.report;
  try { await store.save(terminal); }
  catch { terminal.status = "failed"; terminal.progress = "Analysis failed"; terminal.error = "Could not save the report. Check disk access and free space."; }
  Object.assign(audit, terminal);
  if (!terminal.report) delete audit.report;
  notify(terminal);
}
