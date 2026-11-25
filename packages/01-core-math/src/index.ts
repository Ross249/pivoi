import type { MathPort } from "@pivoi/contracts";
import { qualityFlags } from "./candidates.ts";
import { ground } from "./ground.ts";
import { measure } from "./metrics.ts";

export { qualityFlags } from "./candidates.ts";
export const coreMath: MathPort = { ground, measure, qualityFlags };
export { hitTest, iou } from "./geometry.ts";
export { entropy, fuseSaliency } from "./grids.ts";
export { churn, deadGaze, significantJump, weightedShift } from "./metrics.ts";
