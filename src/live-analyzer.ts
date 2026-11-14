import { join } from "node:path";
import { TemporalAttention } from "./attention";
import { AttentionPool, type AttentionPoolSnapshot } from "./attention-pool";
import { heuristicLabels, selectRegions } from "./analyzer";
import { domSourceMatch, resolveDomSource } from "./dom-source";
import { assessFrameWithJev } from "./frame-assessment";
import { scoreWithJev, type JevOptions } from "./jev";
import { aggregateReport } from "./metrics";
import { LARGE_SCENE_CHANGE, ScenePriority } from "./scene-priority";
import type { AttentionLabel, AttentionReport, AuditConfig, CaptureEvent, CaptureResult, SampleFrame } from "./types";
import { detectChanges, intersectionOverUnion, readRaster, type Raster } from "./visual-diff";

type Prepared = { raster: Raster } | { error: Error };
interface Job {
  frame: SampleFrame; ready: Promise<Prepared>; settle: (value: Prepared) => void; snapshot: AttentionPoolSnapshot;
  controller: AbortController; raster?: Raster; scoresPublished?: boolean; priority?: boolean; lastRequestStartedAtEpochMs?: number;
}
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
 * one workflow, one protected scene-change sample, and one latest slot. */
export function createLiveAnalyzer(config: AuditConfig, directory: string, onUpdate: (report: AttentionReport) => void = () => {}, options: LiveAnalyzerOptions = {}): LiveAnalyzer {
  if (config.analyzer === "jev" && !(options.apiKey ?? process.env.JEV_API_KEY)) throw new Error("JEV_API_KEY is required for Jev analysis.");
  const tracker = new TemporalAttention(), controller = new AbortController();
  const scenePriority = new ScenePriority();
  const seen = new Set<string>(), processed = new Set<string>(), models = new Set<string>(), warnings = new Set<string>();
  const visualEvents = new Map<string, CaptureEvent>();
  let capture: CaptureResult | undefined, previousLocal: { frame: SampleFrame; raster: Raster } | undefined;
  let pool = new AttentionPool(), displayed: AttentionLabel[] = [];
  let previousModel: { frame: SampleFrame; raster: Raster } | undefined;
  let localTail = Promise.resolve(), running: Promise<void> | undefined, pending: Job | undefined, priority: Job | undefined, active: Job | undefined;
  let hadMeasuredAttention = false;
  let scoreDuplicates = 0;
  let baseline: { frame: SampleFrame; raster: Raster } | undefined, baselineRunning: Promise<void> | undefined, baselineJob: Job | undefined;
  let baselineStarted: Promise<void> | undefined, notifyBaselineStarted: (() => void) | undefined;
  let lastPrepared: { job: Job; raster: Raster } | undefined;
  let firstId: string | undefined, firstContentId: string | undefined, finalId: string | undefined;
  let failure: Error | undefined, closed = false, cancelled = false, finished = false;
  const stopped = () => cancelled || !!failure || controller.signal.aborted;
  const jobStopped = (job: Job) => stopped() || job.controller.signal.aborted;
  const checkJob = (job: Job) => { if (jobStopped(job)) throw new Error("Live model sample was cancelled or superseded."); };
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
      ? "The empty zero-second baseline starts its own model assessment during capture. The first visibly changed sample starts content analysis without waiting for that response and is protected until its request starts. Content uses one active workflow, one protected scene-change sample and one latest pending sample; at most two uncancelled workflows run per device including the baseline. The final captured sample is drained without an offline reanalysis pass. A late baseline response updates only its own historical assessment, never current labels."
      : "Local heuristic analysis uses one workflow and one latest pending sample. The first visible content and final captured sample are preserved. No Jev requests are made.");
    result.notes.push("Intermediate screenshots matching the initial empty baseline within pixel tolerance are coalesced without another assessment. DOM metadata alone does not prove visible content; colored screens and small painted features trigger content analysis.");
    result.notes.push("Every captured frame retains local pixel changes. Unscored frames can hold only still-visible targets from an earlier validated score publication; full localization may still be running. Scores and reused localization preserve their original source. Removed targets are not revived by delayed responses.");
    result.notes.push("Each measured frame retains its bounded raw scoreMeasurements batch. Up to 32 continuously validated positive-score targets survive across batches and fill compatible Top N vacancies immediately, including the measured source frame. New scores replace old scores for the same target; nonpositive scores remove it. DOM appearance follows continuously verified identity, while visual patches retain their measurement raster and all scores retain their original source.");
    result.notes.push("Sample timing separates capture timestamps from queue, processing, actual first request, and completion wall-clock times. Coalesced samples did not call the model.");
    result.notes.push("Validated initial Jev scores publish immediately with candidate bounds while localization continues; scoresPublishedAtEpochMs records visibility, and completedAtEpochMs records full workflow completion. Refinement cannot restore a target lost after score publication. A changing sample differing in at least 65% of pixels from the active or previous model scene can interrupt obsolete work when the compatible attention window is below Top N and earlier scores have existed. Valid survivors remain visible. After initial scores publish, the newest prepared sample is reconsidered before refinement; an observed intervening scene change remains eligible even if the newest screenshot is locally unchanged. This includes gradual transitions. Scene samples are protected from latest-sample coalescing; at most three priorities per device, normally at least 1500 capture milliseconds apart, with active priority initial scores protected except for the bounded empty-window emergency. A later qualifying cut may then interrupt its remaining localization. Superseded workflows retain any already published scores but cannot publish late results.");
    result.notes.push("Top N holds visible labels at full opacity until replacement or disappearance. Feature-coverage can reserve one verified positive-score color boundary; unverified boundaries require >=0.5. This does not increase the model's prominence score.");
    result.notes.push("A protected scene priority with an empty live window may duplicate its initial scoring request once after 750 ms, only while the window is still empty, with at most three duplicates per device. Both attempts use identical full evidence and questions; the first fully valid result wins, including all-zero scores. An early invalid or transport result can use that backup immediately; HTTP 4xx stops the group. Each such group makes at most two attempts with no nested retries. The loser is locally aborted and cannot publish. Extra provider work or billing may still occur after client cancellation. scoreRequests and winningScoreRequestStartedAtEpochMs identify initial scoring attempts separately from localization.");
    result.notes.push("Once per device, a completely empty validated window and a real cut of at least 65% in both adjacent and active-scene pixels may bypass the priority cooldown or interrupt an obsolete priority before its first scores. This consumes the same three-priority budget, never a fourth priority. priorityException records empty-window-emergency; unchanged or baseline frames and nonempty windows cannot use it. Further cuts cannot repeatedly consume this exception.");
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
    if (priority?.frame.liveAnalysis) { priority.frame.liveAnalysis.state = "failed"; priority.frame.liveAnalysis.completedAtEpochMs = Date.now(); }
    pending = undefined; priority = undefined;
    emit();
    controller.abort();
  };
  const enqueueLocal = (work: () => Promise<void>) => {
    localTail = localTail.then(async () => { if (!cancelled) await work(); }).catch(cause => fail(cause));
    return localTail;
  };
  const abortable = <T>(work: () => Promise<T>, jobSignal?: AbortSignal): Promise<T> => new Promise((resolve, reject) => {
    const signal = jobSignal ? AbortSignal.any([controller.signal, jobSignal]) : controller.signal;
    const stop = () => { signal.removeEventListener("abort", stop); reject(new Error("Live analysis cancelled.")); };
    if (signal.aborted) { stop(); return; }
    signal.addEventListener("abort", stop, { once: true });
    Promise.resolve().then(() => { if (signal.aborted) throw new Error("Live analysis cancelled."); return work(); }).then(
      value => { signal.removeEventListener("abort", stop); resolve(value); },
      cause => { signal.removeEventListener("abort", stop); reject(cause); },
    );
  });
  const bounded = async <T>(work: () => Promise<T>, milliseconds: number, name: string, frame?: SampleFrame, jobSignal?: AbortSignal): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([abortable(work, jobSignal), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          if (jobSignal?.aborted) return;
          const problem = new Error(`${name} exceeded its ${milliseconds} ms limit.`);
          fail(problem, frame ?? active?.frame); reject(problem);
        }, Math.max(1, milliseconds));
      })]);
    } finally { clearTimeout(timer); }
  };
  const modelOptions = (job: Job): JevOptions => ({ ...options, refineLimit: options.refineLimit ?? config.topN,
    scoreHedge: job.priority && displayed.length === 0 ? {
      delayMs: 750, signal: AbortSignal.any([controller.signal, job.controller.signal]),
      eligibleAtDispatch: () => !jobStopped(job) && active === job && displayed.length === 0 && scoreDuplicates < 3,
      reserveDuplicate: () => {
        if (jobStopped(job) || active !== job || displayed.length !== 0 || scoreDuplicates >= 3) return false;
        scoreDuplicates++; return true;
      },
      onAttempt: attempt => {
        const analysis = job.frame.liveAnalysis!;
        const records = analysis.scoreRequests ??= [], index = records.findIndex(record => record.id === attempt.id);
        // The fetch wrapper dispatches synchronously before this notification.
        // Later status updates retain that actual start, never refinement time.
        const startedAtEpochMs = index >= 0 ? records[index].startedAtEpochMs : job.lastRequestStartedAtEpochMs ?? attempt.startedAtEpochMs;
        const record = { ...attempt, startedAtEpochMs };
        if (index >= 0) records[index] = record; else records.push(record);
        if (record.state === "won") {
          analysis.winningScoreRequestId = record.id;
          analysis.winningScoreRequestStartedAtEpochMs = startedAtEpochMs;
        }
        emit();
      },
    } : undefined,
    fetch: (url, init) => {
      checkJob(job);
      const frame = job.frame;
      job.lastRequestStartedAtEpochMs = Date.now();
      frame.liveAnalysis!.requestStartedAtEpochMs ??= job.lastRequestStartedAtEpochMs;
      const response = (options.fetch ?? globalThis.fetch)(url, { ...init, signal: AbortSignal.any([...(init.signal ? [init.signal] : []), controller.signal, job.controller.signal]) });
      if (frame.id === baseline?.frame.id) notifyBaselineStarted?.();
      emit();
      return abortable(() => response, job.controller.signal);
    },
    sleep: ms => abortable(() => (options.sleep ?? ((delay: number) => Bun.sleep(delay)))(ms), job.controller.signal),
  });

  const recordSnapshot = (frame: SampleFrame, current: AttentionPool) => {
    for (const job of [active, priority, pending, lastPrepared?.job]) if (job?.frame.id === frame.id) job.snapshot = current.snapshot();
  };
  const holdOn = (frame: SampleFrame, raster: Raster, current = pool, preferred = displayed) => {
    current.observe(frame, raster, ids => tracker.invalidateActive(ids));
    frame.labels = current.window(frame, preferred, config.topN);
    if (current === pool) displayed = frame.labels;
    frame.analysis = frame.labels.length ? "tracked" : "skipped";
    recordSnapshot(frame, current);
    return frame.labels;
  };
  const publish = async (job: Job, source: SampleFrame, raster: Raster, labels: AttentionLabel[], snapshot: AttentionPoolSnapshot, complete: boolean) => {
    if (jobStopped(job)) return;
    const target = capture!.frames.find(frame => frame.id === source.id)!;
    const incumbents = target.labels;
    // Refinement has no new prominence evidence. Only continuously surviving
    // origins can enter the live pool again after the initial score publish.
    const survivors = job.scoresPublished ? new Set(pool.snapshot().filter(entry =>
      (entry.current.tracking?.sourceFrameId ?? entry.current.frameId) === source.id)
      .map(entry => entry.current.tracking?.sourceRegionId ?? entry.current.regionId)) : undefined;
    const liveLabels = survivors ? labels.filter(label => label.score <= 0 || survivors.has(label.regionId)) : labels;
    source.scoreMeasurements = structuredClone(labels.slice(0, 8));
    source.labels = tracker.rank(liveLabels, config.topN);
    for (const region of tracker.activeRegions()) if (!source.regions.some(item => item.id === region.id)) source.regions.push(region);
    const replay = pool.withBatch(source, raster, liveLabels, source.labels, snapshot);
    source.labels = replay.window(source, [...source.labels, ...incumbents], config.topN);
    const refinedHistory = incumbents.map(label => {
      const refined = !label.tracking && labels.find(item => item.regionId === label.regionId);
      return refined ? { ...label, ...refined, attention: label.attention } : label;
    });
    const conflictingHistory = refinedHistory.some((label, index) => refinedHistory.slice(index + 1)
      .some(other => intersectionOverUnion(label.bbox, other.bbox) > .7));
    // A historical window keeps its published identities. If final bounds
    // make them incompatible, keep its earlier geometry; full refined bounds
    // remain in scoreMeasurements and the current window reranks below.
    target.labels = survivors && previousLocal?.frame.id !== source.id
      ? conflictingHistory ? incumbents : refinedHistory : source.labels;
    target.scoreMeasurements = source.scoreMeasurements; target.regions = source.regions; target.analysis = "analyzed";
    if (source.assessment) target.assessment = source.assessment;
    let replayWindow = source.labels;
    recordSnapshot(source, replay);
    // Validate through every intervening screenshot. Checking only the newest
    // frame would resurrect an old target that disappeared and later returned.
    for (const frame of capture!.frames) {
      if (!processed.has(frame.id) || frame.timestampMs <= source.timestampMs) continue;
      const historical = job.scoresPublished && frame.id !== previousLocal?.frame.id
        ? { labels: frame.labels, analysis: frame.analysis } : undefined;
      const current = previousLocal?.frame.id === frame.id ? previousLocal.raster
        : replay.size ? await readRaster(join(directory, frame.screenshot), frame) : undefined;
      if (jobStopped(job)) return;
      if (current) replayWindow = holdOn(frame, current, replay, replayWindow);
      else { frame.labels = []; frame.analysis = "skipped"; replayWindow = []; recordSnapshot(frame, replay); }
      // The live survivor set is narrower than earlier published windows.
      // Refining now must not erase a target that was visible back then.
      if (historical) { frame.labels = historical.labels; frame.analysis = historical.analysis; }
    }
    pool = replay; displayed = replayWindow;
    if (!job.scoresPublished && labels.some(label => label.score > 0)) hadMeasuredAttention = true;
    if (!complete) { job.scoresPublished = true; target.liveAnalysis!.scoresPublishedAtEpochMs = Date.now(); }
    else { target.liveAnalysis!.state = "complete"; target.liveAnalysis!.completedAtEpochMs = Date.now(); }
    emit();
  };

  const processModel = async (job: Job, raster: Raster) => {
    checkJob(job);
    const source = job.frame;
    const sourceSnapshot = job.snapshot;
    source.liveAnalysis!.state = "analyzing";
    source.liveAnalysis!.startedAtEpochMs = Date.now();
    emit();
    // Wait only until the baseline request has actually been dispatched, never
    // for its response. This preserves zero-first evidence during rapid pushes.
    if (baselineStarted) await abortable(() => baselineStarted!, job.controller.signal);
    if (jobStopped(job)) return;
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
      const result = await scoreWithJev(working, candidates, previous?.frame, directory, { ...modelOptions(job), onScores: async scored => {
        checkJob(job);
        models.add(scored.model);
        await enqueueLocal(async () => {
          await publish(job, working, raster, scored.labels, sourceSnapshot, false);
          if (jobStopped(job)) return;
          // Published prominence is valid comparison evidence even when the
          // following scene priority cancels this source's optional refinement.
          previousModel = { frame: working, raster };
          // A cut can arrive before the first measured scores exist. Recheck
          // the latest prepared sample now, before refining obsolete pixels.
          if (lastPrepared && lastPrepared.job !== job)
            prioritizeScene(lastPrepared.job, lastPrepared.raster, true);
        });
        checkJob(job);
      } });
      if (jobStopped(job)) return;
      labels = result.labels; models.add(result.model); result.warnings.forEach(warning => warnings.add(warning));
    } else if (config.analyzer === "jev") {
      working.assessment = await assessFrameWithJev(working, directory, modelOptions(job));
      if (jobStopped(job)) return;
      models.add(working.assessment.model); labels = [];
    } else labels = heuristicLabels(sampled, candidates, raster);
    if (jobStopped(job)) return;
    await enqueueLocal(() => publish(job, working, raster, labels, sourceSnapshot, true));
    if (jobStopped(job)) return;
    previousModel = { frame: working, raster };
  };
  const nextJob = () => {
    if (priority) { const job = priority; priority = undefined; return job; }
    const job = pending; pending = undefined; return job;
  };
  const pump = () => {
    if (running || (!priority && !pending) || cancelled || failure) return;
    const first = nextJob();
    running = (async () => {
      let job: Job | undefined = first;
      while (job && !cancelled && !failure) {
        active = job;
        const prepared = await job.ready;
        if (cancelled) break;
        if ("error" in prepared) { fail(prepared.error, job.frame); break; }
        // A queued local read is not a model request yet. If newer work arrived
        // while it was waiting, use that latest sample; never discard frame 0.
        if (!job.priority && job.frame.id !== firstId && job.frame.id !== firstContentId && (priority || pending)) {
          job.frame.liveAnalysis!.state = "coalesced";
          job = nextJob();
          continue;
        }
        const current = job;
        try { await bounded(() => processModel(current, prepared.raster), options.workflowTimeoutMs ?? 60_000, "Live model workflow", current.frame, current.controller.signal); }
        catch (cause) { if (!jobStopped(current)) fail(cause, current.frame); }
        active = undefined;
        job = nextJob();
      }
      active = undefined;
    })().catch(cause => fail(cause)).finally(() => { running = undefined; pump(); });
  };

  const prioritizeScene = (job: Job, raster: Raster, reconsider = false): boolean => {
    const reference = active?.raster ?? previousModel?.raster;
    const referenceFrame = active?.frame ?? previousModel?.frame;
    if (config.analyzer !== "jev" || !hadMeasuredAttention || job.frame.labels.length >= config.topN
      || priority || active === job || !referenceFrame || job.frame.timestampMs <= referenceFrame.timestampMs
      || emptyWhiteBaseline(raster) || (baseline && sameBaseline(baseline.raster, raster))) return false;
    const changed = job.frame.visualChange ?? 0;
    // Retain evidence of a real intervening cut when a later unchanged sample
    // replaced it in the pending slot while the first score request was busy.
    const latched = reconsider && capture!.frames.some(frame => processed.has(frame.id)
      && frame.timestampMs > referenceFrame.timestampMs && frame.timestampMs <= job.frame.timestampMs && (frame.visualChange ?? 0) > 0);
    const reservation = scenePriority.reserve(job.frame.timestampMs, changed || Number(latched), reference, raster, {
      // The emergency requires a real local cut, not synthetic latched evidence
      // or a stale frame whose current validated window is no longer empty.
      emptyWindow: displayed.length === 0 && job.frame.labels.length === 0 && changed >= LARGE_SCENE_CHANGE,
      protectedFirstScore: !!active?.priority && !active.scoresPublished,
    });
    if (!reservation) return false;
    job.priority = true; job.frame.liveAnalysis!.priority = "scene-change";
    if (reservation === "empty-window-emergency") job.frame.liveAnalysis!.priorityException = reservation;
    priority = job;
    if (pending && pending !== job && pending.frame.liveAnalysis) pending.frame.liveAnalysis.state = "coalesced";
    pending = undefined;
    job.frame.liveAnalysis!.state = "pending";
    if (active?.frame.liveAnalysis?.state === "analyzing"
      && (active.frame.id !== firstContentId || active.frame.liveAnalysis.requestStartedAtEpochMs !== undefined)) {
      active.frame.liveAnalysis.state = "superseded";
      active.frame.liveAnalysis.supersededAtEpochMs = Date.now();
      active.frame.liveAnalysis.supersededByFrameId = job.frame.id;
      active.controller.abort();
    }
    pump(); return true;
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
          const assessment = await assessFrameWithJev(job.frame, directory, modelOptions(job));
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
    if (!duplicate && prioritizeScene(job, raster)) return;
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
    const job: Job = { frame, ready: prepared, settle: ready, snapshot: [], controller: new AbortController() };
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
        job.snapshot = pool.snapshot();
        previousLocal = { frame, raster }; processed.add(frame.id);
        job.raster = raster;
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
            if (local === localTail && !running && !baselineRunning && !pending && !priority) break;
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
      if (priority?.frame.liveAnalysis) priority.frame.liveAnalysis.state = "failed";
      if (active?.frame.liveAnalysis) active.frame.liveAnalysis.state = "failed";
      if (baselineJob?.frame.liveAnalysis) baselineJob.frame.liveAnalysis.state = "failed";
      const stopped = { error: new Error("Live analysis cancelled.") };
      active?.settle(stopped); pending?.settle(stopped); priority?.settle(stopped);
      pending = undefined; priority = undefined;
      await Promise.allSettled([localTail, running, baselineRunning]);
    },
  };
}
