import type { AttentionReport, CaptureEvent, CaptureResult, Diagnostic, LabelTimeline, SampleFrame } from "./types";

// CLS uses the largest session window: <1 s between shifts, <5 s total.
export function cumulativeLayoutShift(events: CaptureEvent[]): number {
  const shifts = events.filter(event => event.type === "layout-shift" && !event.hadRecentInput && Number.isFinite(event.value) && (event.value ?? 0) > 0)
    .sort((a, b) => a.timestampMs - b.timestampMs);
  let largest = 0, sum = 0, start = -Infinity, last = -Infinity;
  for (const event of shifts) {
    if (event.timestampMs - last < 1000 && event.timestampMs - start < 5000) sum += event.value!;
    else { sum = event.value!; start = event.timestampMs; }
    last = event.timestampMs;
    largest = Math.max(largest, sum);
  }
  return largest;
}

export function aggregateReport(capture: CaptureResult, analyzed: SampleFrame[], model: string): AttentionReport {
  const frames = [...analyzed].sort((a, b) => a.timestampMs - b.timestampMs);
  const timelines = new Map<string, LabelTimeline>();
  const diagnostics: Diagnostic[] = [];
  const analyzedIds = new Set(frames.map(frame => frame.id));
  const timelineFrames = capture.frames.filter(frame => analyzedIds.has(frame.id) || frame.analysis === "tracked").sort((a, b) => a.timestampMs - b.timestampMs);
  for (const frame of timelineFrames) frame.labels.forEach((label, rank) => {
    let timeline = timelines.get(label.regionId);
    if (!timeline) {
      timeline = { regionId: label.regionId, name: label.name, firstAppearanceMs: frame.timestampMs, persistence: 0, samples: [] };
      timelines.set(label.regionId, timeline);
    }
    timeline.samples.push({ frameId: frame.id, timestampMs: frame.timestampMs, score: label.score,
      ...(label.attention ? { attentionScore: label.attention.score } : {}), ...(label.tracking ? { tracking: { ...label.tracking } } : {}), rank: rank + 1, bbox: { ...label.bbox } });
  });
  let previous: SampleFrame | undefined;
  for (const frame of frames) {
    const oldLabels = new Map(previous?.labels.map(label => [label.regionId, label]));
    const newLabels = new Map(frame.labels.map(label => [label.regionId, label]));
    const changes: string[] = [];
    const add = (type: Diagnostic["type"], ids: string[], detail: string) => {
      diagnostics.push({ type, timestampMs: frame.timestampMs, regionIds: ids, detail });
      changes.push(...ids);
    };
    frame.labels.forEach(label => {
      const old = oldLabels.get(label.regionId);
      if (!old) add("appearance", [label.regionId], `${label.name} entered the sampled Top N.`);
      else {
        if (!label.tracking && Math.abs(label.score - old.score) >= 0.75) add("prominence", [label.regionId], `${label.name}: prominence ${old.score.toFixed(1)} → ${label.score.toFixed(1)} between analyzed samples.`);
        const displacement = Math.hypot(label.bbox.x + label.bbox.width / 2 - old.bbox.x - old.bbox.width / 2, label.bbox.y + label.bbox.height / 2 - old.bbox.y - old.bbox.height / 2);
        if (displacement >= 8) add("displacement", [label.regionId], `${label.name} moved ${Math.round(displacement)} viewport pixels between analyzed samples.`);
      }
    });
    for (const label of oldLabels.values()) {
      if (!newLabels.has(label.regionId)) add("disappearance", [label.regionId], `${label.name} left the sampled Top N; this does not imply removal from the page.`);
    }
    const before = previous?.labels.filter(label => newLabels.has(label.regionId)).map(label => label.regionId) ?? [];
    const after = frame.labels.filter(label => oldLabels.has(label.regionId)).map(label => label.regionId);
    if (before.length > 1 && before.join("\0") !== after.join("\0")) add("reordering", after, "Shared regions changed order between analyzed samples.");
    const prominent = frame.labels.filter(label => label.score >= 3);
    if (prominent.length >= 2) add("competition", prominent.map(label => label.regionId), `${prominent.length} sampled regions have prominence of at least 3/4.`);
    if (previous && changes.length && capture.events.some(event => event.type === "layout-shift" && event.timestampMs > previous!.timestampMs && event.timestampMs <= frame.timestampMs)) {
      diagnostics.push({ type: "layout-correlation", timestampMs: frame.timestampMs, regionIds: [...new Set(changes)], detail: "A browser layout shift occurred in the same interval as a label change. Temporal association is not evidence of causation." });
    }
    previous = frame;
  }
  for (const timeline of timelines.values()) timeline.persistence = capture.frames.length ? timeline.samples.length / capture.frames.length : 0;
  const paints = (type: CaptureEvent["type"]) => capture.events.filter(event => event.type === type).map(event => event.timestampMs).sort((a, b) => a - b);
  return {
    cls: cumulativeLayoutShift(capture.events), fcpMs: paints("fcp")[0], lcpMs: paints("lcp").at(-1),
    timelines: [...timelines.values()], diagnostics, analyzedFrames: frames.length, model,
    notes: [
      "Prominence ratings are experimental 0–4 ordinal expectations, not gaze probabilities or a quality score.",
      `Analyzed ${frames.length} of ${capture.frames.length} recorded frames; ${capture.frames.filter(frame => frame.analysis === "tracked").length} additional frames track still-visible labels forward from earlier measurements. Held labels preserve their score source; diagnostics describe analyzed-sample intervals.`,
      "Persistence is the fraction of recorded frames containing a measured or validated held region in Top N, not a measured fraction of viewing time.",
      "Candidate selection is bounded to eight DOM or coordinate regions. Regions outside this set can still attract attention.",
      "CLS uses the largest session window during this recording only; this is not a full-page-lifetime field measurement.",
    ],
  };
}
