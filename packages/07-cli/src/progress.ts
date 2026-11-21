import { readyWindowMs, type AuditProgress, type CaptureOptions, type TimestampMs } from "@peek/contracts";

const seconds = (ms: TimestampMs) => `${Number((ms / 1000).toFixed(1))}s`;

export function progressPrinter(capture: CaptureOptions, write: (message: string) => void) {
  let limit = capture.timeoutMs;
  return (event: AuditProgress) => {
    if (event.phase === "scoring") {
      write(`Scoring ${event.frames} frames · ${event.endedBy}`);
      return;
    }
    const reasons = [
      ...(event.overlay ? ["full-screen overlay"] : []),
      ...(event.assets ? [`${event.assets} scene download${event.assets === 1 ? "" : "s"}`] : []),
      ...(capture.wait ? [`waiting for ${JSON.stringify(capture.wait.selector)} to become ${capture.wait.state}`] : []),
    ];
    const status = event.phase === "ready" ? `Ready · observing up to ${seconds(readyWindowMs)}`
      : event.phase === "loading" ? (reasons.length ? `Loading · ${reasons.join(" + ")}` : "Loading") : "Capturing";
    const change = event.limitMs > limit ? ` · extended to ${seconds(event.limitMs)}` : "";
    limit = event.limitMs;
    write(`${status} · ${seconds(event.elapsedMs)} / ${seconds(limit)}${change}`);
  };
}
