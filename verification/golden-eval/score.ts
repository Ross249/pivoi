import type { ArbiterChoice } from "@pivoi/contracts";
import type { Review } from "./corpus.ts";

export interface Prediction {
  id: string;
  page: string;
  site: string;
  choice: ArbiterChoice;
  rawChoice?: ArbiterChoice;
  latencyMs: number;
  review: Review;
}
const temperatures = [0.25, 0.4, 0.5, 0.65, 0.8, 1, 1.2, 1.5, 2, 2.5, 3];
function acceptedIndices(item: Prediction): number[] {
  return item.review.focus.flatMap((focus) => {
    if (focus === "outside") return [];
    return [focus === "none" ? item.choice.probabilities.length - 1 : focus];
  });
}
function scaled(probabilities: readonly number[], temperature: number): number[] {
  const weights = probabilities.map((p) => p ** (1 / temperature));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return weights.map((weight) => weight / total);
}
function fit(items: Prediction[]): number {
  const training = items.map((row) => {
    const predicted = row.choice.index ?? row.choice.probabilities.length - 1;
    return { probabilities: row.choice.probabilities, predicted, hit: acceptedIndices(row).includes(predicted) };
  });
  if (!training.length) return 1;
  function loss(t: number) {
    return training.reduce((total, row) => {
      const distribution = scaled(row.probabilities, t);
      const confidence = distribution[row.predicted] ?? 0;
      return total - Math.log(Math.max(1e-12, row.hit ? confidence : 1 - confidence));
    }, 0);
  }
  return [...temperatures].sort((a, b) => loss(a) - loss(b) || Math.abs(a - 1) - Math.abs(b - 1))[0] ?? 1;
}
export function scorePredictions(items: Prediction[]) {
  if (!items.length) throw new Error("At least one reviewed prediction is required.");
  const sites = [...new Set(items.map((item) => item.site))];
  const bySite = new Map(sites.map((site) => [site, fit(items.filter((item) => item.site !== site))]));
  const bins = Array.from({ length: 10 }, () => ({ n: 0, hits: 0, confidence: 0 }));
  const pageUsage = new Map<string, { frames: number; tokens: number }>();
  let correct = 0,
    positives = 0,
    detected = 0,
    negatives = 0,
    falsePositives = 0,
    focused = 0,
    covered = 0,
    coveredCorrect = 0,
    usageComplete = true;
  for (const item of items) {
    const predicted = item.choice.index ?? item.choice.probabilities.length - 1;
    const hit = Number(acceptedIndices(item).includes(predicted));
    correct += hit;
    const alarm = ["CLS_HIJACK", "PERIPHERAL_MOTION_DISTRACTION", "SKELETON_TOPOLOGY_MISMATCH"].includes(
      item.choice.attribution,
    );
    if (item.review.hijack === true) {
      positives++;
      if (alarm) detected++;
    } else if (item.review.hijack === false) {
      negatives++;
      if (alarm) falsePositives++;
    }
    if (!item.review.focus.includes("none")) {
      focused++;
      if (item.review.focus.some((focus) => typeof focus === "number")) {
        covered++;
        coveredCorrect += hit;
      }
    }
    const confidence = scaled(item.choice.probabilities, bySite.get(item.site) ?? 1)[predicted] ?? 0;
    const bin = bins[Math.min(9, Math.floor(confidence * 10))];
    if (!bin) throw new Error("Invalid confidence.");
    bin.n++;
    bin.hits += hit;
    bin.confidence += confidence;
    const page = pageUsage.get(item.page) ?? { frames: 0, tokens: 0 };
    page.frames++;
    if (item.choice.tokens === null) usageComplete = false;
    else page.tokens += item.choice.tokens;
    pageUsage.set(item.page, page);
  }
  const pages = [...pageUsage.values()];
  return {
    samples: items.length,
    top1Agreement: correct / items.length,
    hijackRecall: positives ? detected / positives : null,
    positiveHijacks: positives,
    negativeHijacks: negatives,
    hijackPrecision: detected + falsePositives ? detected / (detected + falsePositives) : null,
    hijackFalsePositiveRate: negatives ? falsePositives / negatives : null,
    candidateCoverageRate: focused ? covered / focused : null,
    conditionalTop1Agreement: covered ? coveredCorrect / covered : null,
    focusedSamples: focused,
    coveredSamples: covered,
    falsePositiveHijacks: falsePositives,
    ece: bins.reduce((total, bin) => total + Math.abs(bin.hits - bin.confidence), 0) / items.length,
    temperatureByHeldOutSite: Object.fromEntries(bySite),
    temperatureForFutureRuns: fit(items),
    p95LatencyMs:
      items.map((item) => item.latencyMs).sort((a, b) => a - b)[Math.ceil(items.length * 0.95) - 1] ?? 0,
    maxPageTokens: usageComplete ? Math.max(...pages.map((p) => p.tokens)) : null,
    projected15FrameTokens: usageComplete
      ? Math.ceil(Math.max(...pages.map((p) => (15 * p.tokens) / p.frames)))
      : null,
    maxObservedFramesPerPage: Math.max(...pages.map((p) => p.frames)),
    usageComplete,
  };
}
