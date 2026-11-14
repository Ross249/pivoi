import { join } from "node:path";
import { TemporalAttention } from "./attention";
import { heuristicLabels, selectRegions } from "./analyzer";
import { domSourceMatch, resolveDomSource } from "./dom-source";
import { assessFrameWithJev } from "./frame-assessment";
import { scoreWithJev, type JevOptions } from "./jev";
import { trackLabels, trackedSourceId } from "./label-tracking";
import { aggregateReport } from "./metrics";
import type { AttentionLabel, AttentionReport, AuditConfig, CaptureEvent, CaptureResult, SampleFrame } from "./types";
import { detectChanges, intersectionOverUnion, readRaster, type Raster } from "./visual-diff";

type Prepared = { raster: Raster } | { error: Error };
interface Job { frame: SampleFrame; ready: Promise<Prepared>; settle: (value: Prepared) => void }
const emptyWhiteBaseline = (raster: Raster): boolean => raster.data.every(value => value >= 250)
  && raster.data.every(value => Math.abs(value - raster.data[0]) <= 2);
const sameBaseline = (before: Raster, after: Raster): boolean => before.width === after.width && before.height === after.height
  && before.viewportWidth === after.viewportWidth && before.viewportHeight === after.viewportHeight
  && before.data.every((value, index) => Math.abs(value - after.data[index]) <= 2);
export interface LiveAnalyzerOptions extends JevOptions {
  workflowTimeoutMs?: number;
  finalDrainTimeoutMs?: number;
}
export interface LiveAnalyzer {
  push(frame: SampleFrame, capture: CaptureResult): void;
  finish(capture: CaptureResult): Promise<AttentionReport>;
  cancel(): Promise<void>;
}

/** An empty zero baseline has one independent assessment lane. Content uses
 * one workflow and one latest slot, preserving its first visible sample. */
export function createLiveAnalyzer(config: AuditConfig, directory: string, onUpdate: (report: AttentionReport) => void = () => {}, options: LiveAnalyzerOptions = {}): LiveAnalyzer {
  if (config.analyzer === "jev" && !(options.apiKey ?? process.env.JEV_API_KEY)) throw new Error("JEV_API_KEY is required for Jev analysis.");
  const tracker = new TemporalAttention(), controller = new AbortController();
  const seen = new Set<string>(), processed = new Set<string>(), models = new Set<string>(), warnings = new Set<string>();
  const visualEvents = new Map<string, CaptureEvent>();
  let capture: CaptureResult | undefined, previousLocal: { frame: SampleFrame; raster: Raster } | undefined;
  let measured: { frame: SampleFrame; raster: Raster } | undefined, visibleIds = new Set<string>();
  let displayedIds: string[] = [];
  let previousModel: { frame: SampleFrame; raster: Raster } | undefined;
  let localTail = Promise.resolve(), running: Promise<void> | undefined, pending: Job | undefined, active: Job | undefined;
  let baseline: { frame: SampleFrame; raster: Raster } | undefined, baselineRunning: Promise<void> | undefined, baselineJob: Job | undefined;
  let baselineStarted: Promise<void> | undefined, notifyBaselineStarted: (() => void) | undefined;
  let lastPrepared: { job: Job; raster: Raster } | undefined;
  let firstId: string | undefined, firstContentId: string | undefined, finalId: string | undefined;
  let failure: Error | undefined, closed = false, cancelled = false, finished = false;
  const stopped = () => cancelled || !!failure || controller.signal.aborted;
  const error = (value: unknown) => value instanceof Error ? value : new Error("Live attention analysis failed.");
  const syncEvents = () => {
    if (capture) {
      const events = [...capture.events.filter(event => !visualEvents.has(event.id)), ...visualEvents.values()].sort((a, b) => a.timestampMs - b.timestampMs);
      capture.events.splice(0, capture.events.length, ...events);
    }
  };
  const report = (): AttentionReport => {
    syncEvents();
    const model = config.analyzer === "heuristic" ? "Local visual heuristic (not Jev)" : [...models].join(", ") || "Jev live analysis pending";
    const result = aggregateReport(capture!, capture!.frames.filter(frame => frame.analysis === "analyzed"), model);
    result.notes.push(config.analyzer === "jev"
      ? "The empty zero-second baseline starts its own model assessment during capture. The first visibly changed sample starts content analysis without waiting for that response and cannot be superseded. Content uses one workflow plus one latest pending sample; at most two workflows run per device (four per paired audit). The final captured sample is drained without an offline reanalysis pass. A late baseline response updates only its own historical assessment, never current labels."
      : "Local heuristic analysis uses one workflow and one latest pending sample. The first visible content and final captured sample are preserved. No Jev requests are made.");
    result.notes.push("Intermediate screenshots matching the initial empty baseline within pixel tolerance are coalesced without another assessment. DOM metadata alone does not prove visible content; colored screens and small painted features trigger content analysis.");
    result.notes.push("Every captured frame retains local pixel changes. Unscored frames can hold only still-visible targets from an earlier completed measurement; scores and reused localization preserve their original source. Removed targets are not revived by delayed responses.");
    result.notes.push("Each measured frame retains its bounded raw scoreMeasurements batch. If a displayed target disappears, still-visible positive-score Jev candidates from the latest batch can fill the vacant slot; incumbents keep priority and every reserve is validated on every intervening screenshot.");
    result.notes.push("Sample timing separates capture timestamps from queue, processing, actual first request, and completion wall-clock times. Coalesced samples did not call the model.");
    result.notes.push("Top N holds visible labels at full opacity until replacement or disappearance. Feature-coverage can reserve one verified positive-score color boundary; unverified boundaries require >=0.5. This does not increase the model's prominence score.");
    result.notes.push(...warnings);
    if (failure) result.notes.push(`Live analysis stopped: ${failure.message}`);
    return result;
  };
  const emit = () => {
    if (!capture || cancelled || finished) return;
    try { onUpdate(report()); } catch (cause) { failure ??= error(cause); }
  };
  const fail = (cause: unknown, frame?: SampleFrame) => {
    if (!cancelled) failure ??= error(cause);
    if (frame?.liveAnalysis) { frame.liveAnalysis.state = "failed"; frame.liveAnalysis.completedAtEpochMs = Date.now(); }
    if (pending?.frame.liveAnalysis) { pending.frame.liveAnalysis.state = "failed"; pending.frame.liveAnalysis.completedAtEpochMs = Date.now(); }
    pending = undefined;
    emit();
    controller.abort();
  };
  const enqueueLocal = (work: () => Promise<void>) => {
    localTail = localTail.then(async () => { if (!cancelled) await work(); }).catch(cause => fail(cause));
    return localTail;
  };
  const abortable = <T>(work: () => Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    const signal = controller.signal;
    const stop = () => { signal.removeEventListener("abort", stop); reject(new Error("Live analysis cancelled.")); };
    if (signal.aborted) { stop(); return; }
    signal.addEventListener("abort", stop, { once: true });
    Promise.resolve().then(() => { if (signal.aborted) throw new Error("Live analysis cancelled."); return work(); }).then(
      value => { signal.removeEventListener("abort", stop); resolve(value); },
      cause => { signal.removeEventListener("abort", stop); reject(cause); },
    );
  });
  const bounded = async <T>(work: () => Promise<T>, milliseconds: number, name: string, frame?: SampleFrame): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([abortable(work), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const problem = new Error(`${name} exceeded its ${milliseconds} ms limit.`);
          fail(problem, frame ?? active?.frame); reject(problem);
        }, Math.max(1, milliseconds));
      })]);
    } finally { clearTimeout(timer); }
  };
  const modelOptions = (frame: SampleFrame): JevOptions => ({ ...options, refineLimit: options.refineLimit ?? config.topN,
    fetch: (url, init) => abortable(async () => {
      frame.liveAnalysis!.requestStartedAtEpochMs ??= Date.now();
      const response = (options.fetch ?? globalThis.fetch)(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal });
      if (frame.id === baseline?.frame.id) notifyBaselineStarted?.();
      emit();
      return response;
    }),
    sleep: ms => abortable(() => (options.sleep ?? ((delay: number) => Bun.sleep(delay)))(ms)),
  });

  const holdOn = (frame: SampleFrame, raster: Raster) => {
    if (!measured || !visibleIds.size || frame.timestampMs <= measured.frame.timestampMs) { frame.labels = []; frame.analysis = "skipped"; return; }
    const tracked = trackLabels({ ...measured.frame, labels: measured.frame.labels.filter(label => visibleIds.has(trackedSourceId(label))) }, frame, measured.raster, raster);
    const nextVisible = new Set(tracked.map(trackedSourceId));
    tracker.invalidateActive([...visibleIds].filter(id => !nextVisible.has(id)));
    visibleIds = nextVisible;
    const selected: AttentionLabel[] = [];
    const group = (label: AttentionLabel) => {
      const region = frame.regions.find(region => region.id === label.regionId);
      return region?.kind === "text" ? `text:${region.parentId ?? region.domSource?.sourceId ?? region.selector ?? region.id}` : label.regionId;
    };
    const add = (label: AttentionLabel) => {
      if (selected.length < config.topN && !selected.some(other => other.regionId === label.regionId || intersectionOverUnion(other.bbox, label.bbox) > .7)) selected.push(label);
    };
    for (const id of displayedIds) { const label = tracked.find(label => trackedSourceId(label) === id); if (label) add(label); }
    // Fill vacancies from measured scores only. Diversity gets the first pass;
    // retained rank winners are never displaced by a reserve between requests.
    for (const label of tracked) if (!selected.some(other => group(other) === group(label))) add(label);
    for (const label of tracked) add(label);
    frame.labels = selected;
    displayedIds = selected.map(trackedSourceId);
    frame.analysis = frame.labels.length ? "tracked" : "skipped";
  };
  const publish = async (source: SampleFrame, raster: Raster, labels: AttentionLabel[]) => {
    if (stopped()) return;
    const target = capture!.frames.find(frame => frame.id === source.id)!;
    source.scoreMeasurements = structuredClone(labels.slice(0, 8));
    source.labels = tracker.rank(labels, config.topN);
    for (const region of tracker.activeRegions()) if (!source.regions.some(item => item.id === region.id)) source.regions.push(region);
    target.labels = source.labels; target.scoreMeasurements = source.scoreMeasurements; target.regions = source.regions; target.analysis = "analyzed";
    if (source.assessment) target.assessment = source.assessment;
    const reserve = source.scoreMeasurements.filter(label => label.source === "jev" && label.score > 0
      && !source.labels.some(selected => selected.regionId === label.regionId)).sort((a, b) => b.score - a.score);
    measured = { frame: { ...source, labels: [...source.labels, ...reserve], regions: [...source.regions] }, raster };
    visibleIds = new Set(measured.frame.labels.map(trackedSourceId));
    displayedIds = source.labels.map(trackedSourceId);
    // Validate through every intervening screenshot. Checking only the newest
    // frame would resurrect an old target that disappeared and later returned.
    for (const frame of capture!.frames) {
      if (!processed.has(frame.id) || frame.timestampMs <= source.timestampMs) continue;
      const current = previousLocal?.frame.id === frame.id ? previousLocal.raster
        : visibleIds.size ? await readRaster(join(directory, frame.screenshot), frame) : undefined;
      if (stopped()) return;
      if (current) holdOn(frame, current);
      else { frame.labels = []; frame.analysis = "skipped"; }
    }
    target.liveAnalysis!.state = "complete";
    target.liveAnalysis!.completedAtEpochMs = Date.now();
    emit();
  };

  const processModel = async (job: Job, raster: Raster) => {
    const source = job.frame;
    source.liveAnalysis!.state = "analyzing";
    source.liveAnalysis!.startedAtEpochMs = Date.now();
    emit();
    // Wait only until the baseline request has actually been dispatched, never
    // for its response. This preserves zero-first evidence during rapid pushes.
    if (baselineStarted) await abortable(() => baselineStarted!);
    if (stopped()) return;
    const previous = previousModel ?? baseline;
    const changes = previous ? detectChanges(previous.raster, raster).regions : [];
    const sampled = { ...source, labels: [], regions: source.regions.filter(region => region.type === "dom"), changes };
    // A return to the empty baseline is an event, not a localized object on
    // blank pixels. The final such sample gets a full-frame assessment.
    const empty = emptyWhiteBaseline(raster) || (baseline && sameBaseline(baseline.raster, raster));
    const candidates = empty ? [] : selectRegions(sampled, raster, tracker, capture!.events);
    if (empty) tracker.observe(sampled, [], raster, capture!.events);
    tracker.retainValidatedHeld(source.labels);
    const working: SampleFrame = { ...sampled, regions: [...sampled.regions, ...candidates.filter(region => region.type === "visual-region")] };
    let labels: AttentionLabel[];
    if (config.analyzer === "jev" && candidates.length) {
      const result = await scoreWithJev(working, candidates, previous?.frame, directory, modelOptions(source));
      if (stopped()) return;
      labels = result.labels; models.add(result.model); result.warnings.forEach(warning => warnings.add(warning));
    } else if (config.analyzer === "jev") {
      working.assessment = await assessFrameWithJev(working, directory, modelOptions(source));
      if (stopped()) return;
      models.add(working.assessment.model); labels = [];
    } else labels = heuristicLabels(sampled, candidates, raster);
    if (stopped()) return;
    await enqueueLocal(() => publish(working, raster, labels));
    if (stopped()) return;
    previousModel = { frame: working, raster };
  };
  const pump = () => {
    if (running || !pending || cancelled || failure) return;
    const first = pending; pending = undefined;
    running = (async () => {
      let job: Job | undefined = first;
      while (job && !cancelled && !failure) {
        active = job;
        const prepared = await job.ready;
        if (cancelled) break;
        if ("error" in prepared) { fail(prepared.error, job.frame); break; }
        // A queued local read is not a model request yet. If newer work arrived
        // while it was waiting, use that latest sample; never discard frame 0.
        if (job.frame.id !== firstId && job.frame.id !== firstContentId && pending) {
          job.frame.liveAnalysis!.state = "coalesced";
          job = pending; pending = undefined;
          continue;
        }
        const current = job;
        try { await bounded(() => processModel(current, prepared.raster), options.workflowTimeoutMs ?? 60_000, "Live model workflow", current.frame); } catch (cause) { fail(cause, job.frame); }
        active = undefined;
        job = pending; pending = undefined;
      }
      active = undefined;
    })().catch(cause => fail(cause)).finally(() => { running = undefined; pump(); });
  };

  const schedule = (job: Job, raster: Raster) => {
    if (stopped()) return;
    if (job.frame.id === firstId && emptyWhiteBaseline(raster)) {
      baseline ??= { frame: job.frame, raster };
      if (config.analyzer === "jev") {
        baselineJob = job;
        baselineStarted = new Promise(resolve => { notifyBaselineStarted = resolve; });
        baselineRunning = bounded(async () => {
          job.frame.liveAnalysis!.state = "analyzing";
          job.frame.liveAnalysis!.startedAtEpochMs = Date.now(); emit();
          const assessment = await assessFrameWithJev(job.frame, directory, modelOptions(job.frame));
          if (stopped()) return;
          await enqueueLocal(async () => {
            if (stopped()) return;
            job.frame.assessment = assessment; job.frame.labels = []; job.frame.scoreMeasurements = []; job.frame.analysis = "analyzed";
            job.frame.liveAnalysis!.state = "complete"; job.frame.liveAnalysis!.completedAtEpochMs = Date.now();
            models.add(assessment.model); emit();
          });
        }, options.workflowTimeoutMs ?? 60_000, "Live baseline workflow", job.frame)
          .catch(cause => fail(cause, job.frame)).finally(() => { baselineRunning = undefined; baselineJob = undefined; });
        return;
      }
      job.frame.analysis = "analyzed"; job.frame.scoreMeasurements = [];
      job.frame.liveAnalysis!.state = "complete";
      job.frame.liveAnalysis!.startedAtEpochMs = Date.now(); job.frame.liveAnalysis!.completedAtEpochMs = Date.now();
      return;
    }
    const duplicate = baseline && sameBaseline(baseline.raster, raster);
    if (duplicate && job.frame.id !== firstId && job.frame.id !== finalId) { job.frame.liveAnalysis!.state = "coalesced"; return; }
    if (!duplicate) firstContentId ??= job.frame.id;
    job.frame.liveAnalysis!.state = "pending";
    if (pending?.frame.liveAnalysis) pending.frame.liveAnalysis.state = "coalesced";
    pending = job; pump();
  };

  const push = (frame: SampleFrame, liveCapture: CaptureResult) => {
    if (failure && !closed && !cancelled) throw failure;
    if (closed || cancelled || seen.has(frame.id)) return;
    capture = liveCapture;
    if (!capture.frames.some(item => item.id === frame.id)) capture.frames.push(frame);
    seen.add(frame.id); firstId ??= frame.id;
    frame.liveAnalysis = { queuedAtEpochMs: Date.now(), state: failure ? "failed" : "pending" };
    let ready!: (value: Prepared) => void;
    const prepared = new Promise<Prepared>(resolve => { ready = resolve; });
    const job: Job = { frame, ready: prepared, settle: ready };
    enqueueLocal(async () => {
      try {
        if (stopped()) { ready({ error: failure ?? new Error("Live analysis cancelled.") }); return; }
        const raster = await readRaster(join(directory, frame.screenshot), frame);
        if (stopped()) { ready({ error: failure ?? new Error("Live analysis cancelled.") }); return; }
        const changes = previousLocal ? detectChanges(previousLocal.raster, raster, previousLocal.frame.changes) : { fraction: 0, regions: [] };
        frame.visualChange = changes.fraction;
        frame.changes = changes.regions.map(change => ({ ...change, domSource: domSourceMatch(resolveDomSource(frame, change)) }));
        frame.diffResolution = { width: raster.width, height: raster.height };
        const previousTime = previousLocal?.frame.timestampMs ?? -Infinity;
        frame.eventIds = capture!.events.filter(event => event.timestampMs > previousTime && event.timestampMs <= frame.timestampMs).map(event => event.id);
        if (changes.regions.length) {
          const id = `visual-change-${frame.id}`;
          visualEvents.set(id, { id, type: "visual-change", timestampMs: frame.timestampMs, value: changes.fraction, regionIds: changes.regions.map(region => region.id), detail: `${changes.regions.length} local visual changes` });
          frame.eventIds.push(id);
        }
        holdOn(frame, raster);
        previousLocal = { frame, raster }; processed.add(frame.id);
        ready({ raster }); lastPrepared = { job, raster }; schedule(job, raster); emit();
      } catch (cause) { const problem = error(cause); ready({ error: problem }); fail(problem, frame); }
    });
    emit();
  };

  return { push,
    async finish(finalCapture) {
      if (finished) {
        if (cancelled) throw new Error("Live analysis cancelled.");
        if (failure) throw failure;
        return report();
      }
      if (!closed && !failure && finalCapture.frames.length) push(finalCapture.frames.at(-1)!, finalCapture);
      capture = finalCapture; finalId = finalCapture.frames.at(-1)?.id; closed = true;
      // Publishing a model result can append local tracking work, and local
      // completion can start the pending model. Drain both lanes to stability.
      try {
        await bounded(async () => {
          for (;;) {
            const local = localTail; await local;
            if (lastPrepared && lastPrepared.job.frame.id === finalId && lastPrepared.job.frame.liveAnalysis?.state === "coalesced") schedule(lastPrepared.job, lastPrepared.raster);
            await Promise.all([running, baselineRunning]);
            if (local === localTail && !running && !baselineRunning && !pending) break;
          }
        }, options.finalDrainTimeoutMs ?? 60_000, "Live final drain");
      } catch (cause) { failure ??= error(cause); }
      finally { finished = true; }
      if (cancelled) throw new Error("Live analysis cancelled.");
      if (failure) throw failure;
      return report();
    },
    async cancel() {
      closed = true; cancelled = true; controller.abort();
      if (pending?.frame.liveAnalysis) pending.frame.liveAnalysis.state = "failed";
      if (active?.frame.liveAnalysis) active.frame.liveAnalysis.state = "failed";
      if (baselineJob?.frame.liveAnalysis) baselineJob.frame.liveAnalysis.state = "failed";
      const stopped = { error: new Error("Live analysis cancelled.") };
      active?.settle(stopped); pending?.settle(stopped);
      pending = undefined;
      await Promise.allSettled([localTail, running, baselineRunning]);
    },
  };
}
