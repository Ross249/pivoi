import {
  normalizedRatio,
  type ChangeMap,
  type Rect,
  type Viewport,
  type VisualChange,
} from "@pivoi/contracts";

export function changeInRect(map: ChangeMap, rect: Rect, viewport: Viewport): VisualChange {
  const width = viewport.width / map.columns,
    height = viewport.height / map.rows;
  let mass = 0,
    peak = 0,
    covered = 0,
    changed = 0;
  for (let y = 0; y < map.rows; y++) {
    const overlapY = Math.max(
      0,
      Math.min((y + 1) * height, rect.y + rect.height) - Math.max(y * height, rect.y),
    );
    if (!overlapY) continue;
    for (let x = 0; x < map.columns; x++) {
      const overlapX = Math.max(
        0,
        Math.min((x + 1) * width, rect.x + rect.width) - Math.max(x * width, rect.x),
      );
      const fraction = (overlapX * overlapY) / (width * height);
      if (!fraction) continue;
      const value = map.values[y * map.columns + x] ?? 0;
      mass += value * fraction;
      peak = Math.max(peak, value);
      covered += fraction;
      if (value >= 0.02) changed += fraction;
    }
  }
  const total = map.values.reduce((sum, value) => sum + value, 0);
  const ratio = (value: number) => normalizedRatio(Math.max(0, Math.min(1, value)));
  return {
    mean: ratio(covered ? mass / covered : 0),
    peak: ratio(peak),
    share: ratio(total ? mass / total : 0),
    changedArea: ratio(covered ? changed / covered : 0),
  };
}
