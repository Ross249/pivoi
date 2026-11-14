import type { ScoreRequestAttempt } from "./types";

export interface ScoreRequestRaceOptions {
  delayMs: number;
  signal: AbortSignal;
  /** Recheck the empty live window and atomically consume its duplicate budget. */
  reserveDuplicate: () => boolean;
  onAttempt: (attempt: ScoreRequestAttempt) => void;
}

/** One primary and at most one identical backup. Validation, including zero
 * scores, decides the winner; arrival of an invalid response never publishes. */
export function raceScoreRequest<T>(request: (signal: AbortSignal) => Promise<unknown>, validate: (body: unknown) => T,
  options: ScoreRequestRaceOptions, fatal: (cause: unknown) => boolean): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false, duplicateConsidered = false, timer: ReturnType<typeof setTimeout> | undefined;
    const attempts: { record: ScoreRequestAttempt; controller: AbortController }[] = [];
    const notify = (record: ScoreRequestAttempt) => {
      try { options.onAttempt({ ...record }); return true; }
      catch (cause) { fail(cause); return false; }
    };
    const cleanup = () => { clearTimeout(timer); options.signal.removeEventListener("abort", abort); };
    const cancelPending = () => {
      for (const attempt of attempts) if (attempt.record.state === "pending") {
        attempt.record.state = "cancelled"; attempt.record.settledAtEpochMs = Date.now();
        attempt.controller.abort(); notify(attempt.record);
      }
    };
    const fail = (cause: unknown) => {
      if (settled) return;
      settled = true; cleanup(); cancelPending(); reject(cause);
    };
    const abort = () => fail(new Error("Scene score requests cancelled."));
    const duplicate = () => {
      if (settled || duplicateConsidered) return false;
      duplicateConsidered = true; clearTimeout(timer);
      try { if (!options.reserveDuplicate()) return false; }
      catch (cause) { fail(cause); return false; }
      if (settled || options.signal.aborted) return false;
      launch(2); return true;
    };
    const launch = (ordinal: 1 | 2) => {
      const controller = new AbortController();
      const record: ScoreRequestAttempt = { id: crypto.randomUUID(), ordinal, startedAtEpochMs: Date.now(), state: "pending" };
      attempts.push({ record, controller });
      // Invoke the request before notifying observers, so reporting work does
      // not delay dispatch or inflate the attempt's local start timestamp.
      let pending: Promise<unknown>;
      try { pending = request(controller.signal); } catch (cause) { pending = Promise.reject(cause); }
      notify(record);
      void pending.then(body => {
        if (settled) return;
        const result = validate(body);
        record.state = "won"; record.settledAtEpochMs = Date.now();
        if (!notify(record) || settled) return;
        settled = true; cleanup(); cancelPending(); resolve(result);
      }).catch(cause => {
        if (settled) return;
        record.state = "failed"; record.settledAtEpochMs = Date.now(); notify(record);
        try { if (fatal(cause)) { fail(cause); return; } }
        catch (policyError) { fail(policyError); return; }
        // An early invalid/transport result uses the one backup immediately,
        // rather than leaving a rejected primary waiting for a dead timer.
        if (ordinal === 1 && attempts.length === 1 && duplicate()) return;
        if (attempts.every(attempt => attempt.record.state !== "pending")) fail(cause);
      });
    };
    if (options.signal.aborted) { abort(); return; }
    options.signal.addEventListener("abort", abort, { once: true });
    launch(1);
    if (!settled) timer = setTimeout(() => { duplicate(); }, options.delayMs);
  });
}
