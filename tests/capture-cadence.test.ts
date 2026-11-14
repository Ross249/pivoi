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

  test("event work keeps a 100ms start gap without resetting the periodic clock", () => {
    const cadence = new CaptureCadence(0, 500);
    cadence.started(100);
    expect(cadence.canWake(120)).toBe(false);
    expect(cadence.canWake(199)).toBe(false);
    expect(cadence.canWake(200)).toBe(true);
    cadence.started(480);
    expect(cadence.delay(500, 3000)).toBe(80);
    expect(cadence.delay(680, 3000)).toBe(0);
    cadence.started(680);
    expect(cadence.delay(700, 3000)).toBe(300);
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
});
