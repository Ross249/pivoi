import { describe, expect, test } from "bun:test";
import { CaptureCadence } from "../src/capture-cadence";

describe("capture cadence", () => {
  test("500ms starts include sampling work instead of waiting another interval", () => {
    const cadence = new CaptureCadence(0, 500);
    expect(cadence.delay(0, 3000)).toBe(500);
    cadence.started(500);
    expect(cadence.delay(680, 3000)).toBe(320);
    cadence.started(1000);
    expect(cadence.delay(1180, 3000)).toBe(320);
  });

  test("600ms sampling starts again immediately and coalesces missed ticks", () => {
    const cadence = new CaptureCadence(0, 500);
    cadence.started(500);
    expect(cadence.delay(1100, 4000)).toBe(0);
    cadence.started(1100);
    expect(cadence.delay(1700, 4000)).toBe(0);
    cadence.started(1700);
    expect(cadence.delay(1720, 4000)).toBe(280);
  });

  test("continuous mutations advance each tick once without adding samples", () => {
    const cadence = new CaptureCadence(0, 500);
    const starts: number[] = [];
    for (let now = 1; now < 3000; now++) if (cadence.canWake(now) || cadence.delay(now, 3000) === 0) {
      starts.push(now); cadence.started(now);
    }
    expect(starts).toEqual([400, 900, 1400, 1900, 2400, 2900]);
  });

  test("a sparse event consumes the upcoming tick and leaves the fixed clock intact", () => {
    const cadence = new CaptureCadence(0, 500);
    expect(cadence.canWake(100)).toBe(false); expect(cadence.canWake(399)).toBe(false);
    expect(cadence.canWake(400)).toBe(true); expect(cadence.canWake(450)).toBe(true);
    cadence.started(450);
    expect(cadence.delay(500, 3000)).toBe(500); expect(cadence.canWake(899)).toBe(false);
    expect(cadence.delay(1000, 3000)).toBe(0); cadence.started(1000);
    expect(cadence.delay(1080, 3000)).toBe(420); expect(cadence.canWake(1399)).toBe(false);
    expect(cadence.canWake(1400)).toBe(true);
  });

  test("overdue work also consumes an imminent tick instead of double-capturing", () => {
    const cadence = new CaptureCadence(0, 500);
    expect(cadence.delay(900, 3000)).toBe(0); cadence.started(900);
    expect(cadence.delay(980, 3000)).toBe(520); expect(cadence.canWake(1000)).toBe(false);
    expect(cadence.canWake(1400)).toBe(true); cadence.started(1400);
    expect(cadence.delay(1480, 3000)).toBe(520);
  });

  test("the event window scales with the interval and never bypasses the 100ms guard", () => {
    const short = new CaptureCadence(0, 200);
    expect(short.canWake(159)).toBe(false); expect(short.canWake(160)).toBe(true); short.started(160);
    expect(short.delay(200, 1000)).toBe(200); expect(short.canWake(359)).toBe(false); expect(short.canWake(360)).toBe(true);
    const minimal = new CaptureCadence(0, 100);
    expect(minimal.canWake(80)).toBe(false); expect(minimal.canWake(99)).toBe(false); expect(minimal.canWake(100)).toBe(true);
    minimal.started(100); expect(minimal.canWake(180)).toBe(false); expect(minimal.delay(180, 1000)).toBe(20);
    const long = new CaptureCadence(0, 1000);
    expect(long.canWake(899)).toBe(false); expect(long.canWake(900)).toBe(true);
  });

  test("actual dispatch after a stalled command skips overdue ticks only once", () => {
    const cadence = new CaptureCadence(0, 500);
    cadence.started(500);
    expect(cadence.delay(2200, 4000)).toBe(0);
    cadence.started(2200);
    expect(cadence.delay(2220, 4000)).toBe(280);
  });

  test("navigation skips are throttled and all waits end at the deadline", () => {
    const cadence = new CaptureCadence(0, 500);
    cadence.defer(600);
    expect(cadence.delay(600, 3000)).toBe(100);
    expect(cadence.canWake(699)).toBe(false);
    expect(cadence.delay(600, 650)).toBe(50);
    expect(cadence.delay(650, 650)).toBe(0);
    expect(cadence.delay(700, 650)).toBe(0);
    cadence.started(700);
    expect(cadence.delay(720, 3000)).toBe(280);
  });

  test("navigation backoff and deadlines still bound event-triggered work", () => {
    const cadence = new CaptureCadence(0, 500);
    cadence.defer(390);
    expect(cadence.canWake(400)).toBe(false); expect(cadence.canWake(489)).toBe(false); expect(cadence.canWake(490)).toBe(true);
    cadence.started(490);
    expect(cadence.delay(500, 550)).toBe(50); expect(cadence.delay(550, 550)).toBe(0);
    expect(cadence.canWake(590)).toBe(false); expect(cadence.delay(600, 550)).toBe(0);
  });
});
