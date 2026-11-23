import type { MathPort } from "@pivoi/contracts";
import { ground } from "./ground.ts";
import { measure } from "./metrics.ts";

import { qualityFlags } from "./candidates.ts";
export { qualityFlags, distinctUnits, usableRect } from "./candidates.ts";
export const coreMath: MathPort = { ground, measure, qualityFlags };
export { center, clipRect, contains, distance, hitTest, intersection, iou } from "./geometry.ts";
export { entropy, fuseSaliency, peakPoint, saliencyInRect } from "./grids.ts";
export { changeInRect } from "./visual.ts";
export { churn, deadGaze, significantJump, visibleShift, weightedShift } from "./metrics.ts";
