import type { Raster } from "./visual-diff";

export const MAX_SCENE_PRIORITIES = 3;
const MIN_SCENE_INTERVAL_MS = 1500;
export const LARGE_SCENE_CHANGE = .65;

/** Same RGB threshold as local differences, without building change regions. */
function changedFraction(before: Raster, after: Raster): number {
  if (before.width !== after.width || before.height !== after.height || before.data.length !== after.data.length) return 1;
  let changed = 0;
  for (let i = 0; i < after.data.length; i += 3) if (Math.max(Math.abs(after.data[i] - before.data[i]),
    Math.abs(after.data[i + 1] - before.data[i + 1]), Math.abs(after.data[i + 2] - before.data[i + 2])) >= 12) changed++;
  return changed / (after.data.length / 3 || 1);
}

/** An underfilled validated attention window is required by the caller. The budget,
 * cooldown and protected priority workflow bound interruption under animation. */
export class ScenePriority {
  private count = 0;
  private lastTimestamp = -Infinity;
  private emergencyUsed = false;
  reserve(timestampMs: number, localChange: number, reference: Raster | undefined, current: Raster,
    options: { emptyWindow: boolean; protectedFirstScore: boolean } = { emptyWindow: false, protectedFirstScore: false }): boolean | "empty-window-emergency" {
    if (!reference || this.count >= MAX_SCENE_PRIORITIES || timestampMs <= this.lastTimestamp
      || localChange <= 0 || changedFraction(reference, current) < LARGE_SCENE_CHANGE) return false;
    const blocked = timestampMs - this.lastTimestamp < MIN_SCENE_INTERVAL_MS || options.protectedFirstScore;
    if (blocked && (!options.emptyWindow || localChange < LARGE_SCENE_CHANGE || this.emergencyUsed)) return false;
    this.count++; this.lastTimestamp = timestampMs;
    if (!blocked) return true;
    this.emergencyUsed = true;
    return "empty-window-emergency";
  }
}
