import { timestampMs, type Clock } from "@peek/contracts";

export function createClock(): Clock {
  const start = performance.now();
  return {
    now: () => timestampMs(performance.now() - start),
    after(duration, callback) {
      const timer = setTimeout(callback, duration);
      return () => clearTimeout(timer);
    },
  };
}
