import {
  arbiterSchemaVersion,
  errorMessage,
  failure,
  normalizedRatio,
  success,
  timestampMs,
  type ArbiterChoice,
  type ArbiterPort,
  type ArbiterState,
  type AuditError,
  type TimestampMs,
} from "@pivoi/contracts";
import { cassetteKey, readCassette, writeCassette } from "./cassette.ts";
import { jevModel, officialEndpoint, requestChoice } from "./remote.ts";
import { constrainAttribution, stateFor } from "./state.ts";

export { canonicalJson, cassetteKey, readCassette, writeCassette } from "./cassette.ts";
export { createLocalArbiter, localChoice, localModelId } from "./local.ts";
export { constrainAttribution, stateFor } from "./state.ts";
export {
  classifyAttribution,
  formatArbiterPrompt,
  jevModel,
  officialEndpoint,
  requestChoice,
  sceneKind,
  type ArbiterSceneKind,
} from "./remote.ts";

/** Default temperature from the leave-one-site-out calibration. */
export const defaultArbiterTemperature = normalizedRatio(0.65);

export function ruleChoice(state: ArbiterState): ArbiterChoice {
  const { candidates, transition } = state;
  const banner =
    transition === "layout" ? candidates.findIndex((candidate) => candidate.role === "banner") : -1;
  const motion =
    transition === "motion"
      ? candidates.findIndex((candidate) => candidate.motion && candidate.position === "edge")
      : -1;
  const index = banner >= 0 ? banner : motion >= 0 ? motion : candidates.length ? 0 : null;
  const attribution =
    banner >= 0
      ? "CLS_HIJACK"
      : motion >= 0
        ? "PERIPHERAL_MOTION_DISTRACTION"
        : transition === "skeleton"
          ? "SKELETON_TOPOLOGY_MISMATCH"
          : "NORMAL";
  const confidence = normalizedRatio(index === null ? 1 : 0.82);
  return {
    index,
    confidence,
    attribution,
    tokens: null,
    probabilities: [...candidates, null].map((_, i) =>
      normalizedRatio(i === (index ?? candidates.length) ? confidence : (1 - confidence) / candidates.length),
    ),
  };
}

function calibrate(choice: ArbiterChoice, temperature: number): ArbiterChoice {
  if (temperature === 1) return choice;
  const peak = Math.max(...choice.probabilities);
  const tempered = choice.probabilities.map((p) => (p === peak ? 1 : (p / peak) ** (1 / temperature)));
  const total = tempered.reduce((sum, value) => sum + value, 0);
  const probabilities = tempered.map((p) => normalizedRatio(p / total));
  return {
    ...choice,
    probabilities,
    confidence: probabilities[choice.index ?? probabilities.length - 1] ?? normalizedRatio(0),
  };
}

interface Options {
  directory: string;
  apiKey?: string;
  endpoint?: string;
  modelId?: string;
  record?: boolean;
  timeoutMs?: TimestampMs;
  temperature?: number;
}

export function createArbiter(options: Options): ArbiterPort {
  const temperature = options.temperature ?? 1;
  if (!Number.isFinite(temperature) || temperature <= 0)
    throw new Error("Jev temperature must be finite and positive.");
  const modelId = options.modelId ?? jevModel;
  const endpoint = options.endpoint ?? officialEndpoint;
  const origin = endpoint === officialEndpoint ? "live" : "fixture-mock";
  const inflight = new Map<string, Promise<Awaited<ReturnType<ArbiterPort["choose"]>>>>();
  const recorded = new Map<string, ArbiterChoice>();
  return {
    modelId,
    async choose(input, signal) {
      const state = stateFor(input);
      if (signal.aborted) return failure("AUDIT_DEADLINE", "Jev arbitration was cancelled.");
      if (input.mode === "offline" || !state.candidates.length) {
        return success({ choice: constrainAttribution(state, ruleChoice(state)), source: "rule", degradations: [] });
      }
      if (input.mode === "replay") {
        const replay = await readCassette(options.directory, state, modelId);
        return replay.ok
          ? success({
              choice: calibrate(constrainAttribution(state, replay.value.choice), temperature),
              source: "replay",
              degradations: [],
            })
          : replay;
      }
      const key = cassetteKey(state, modelId);
      const persisted = options.record ? recorded.get(key) : undefined;
      if (persisted) {
        return success({ choice: calibrate(constrainAttribution(state, persisted), temperature), source: "live", degradations: [] });
      }
      const pending = inflight.get(key);
      if (pending) return pending;
      const run = (async (): Promise<Awaited<ReturnType<ArbiterPort["choose"]>>> => {
        const degradations: AuditError[] = [];
        try {
          if (!options.apiKey) throw new Error("JEV_API_KEY is missing.");
          let choice = await requestChoice(
            state,
            {
              endpoint,
              modelId,
              apiKey: options.apiKey,
              timeoutMs: options.timeoutMs ?? timestampMs(1800),
            },
            signal,
          );
          if (options.record) {
            const saved = await writeCassette(options.directory, {
              schemaVersion: arbiterSchemaVersion,
              modelId,
              state,
              choice,
              origin,
            });
            if (!saved.ok) return saved;
            choice = saved.value.choice;
            recorded.set(key, choice);
          }
          return success({ choice: calibrate(constrainAttribution(state, choice), temperature), source: "live", degradations });
        } catch (error) {
          if (signal.aborted) return failure("AUDIT_DEADLINE", "Jev arbitration was cancelled.");
          if (error instanceof Error && error.name === "TimeoutError") {
            degradations.push({
              code: "JEV_TIMEOUT_FALLBACK_USED",
              message: "The Jev deadline elapsed and rule arbitration completed the frame.",
            });
          }
          degradations.push({
            code: "JEV_UNAVAILABLE_RULE_FALLBACK",
            message: errorMessage(error).slice(0, 230),
          });
          return success({ choice: constrainAttribution(state, ruleChoice(state)), source: "rule", degradations });
        }
      })();
      inflight.set(key, run);
      try {
        return await run;
      } finally {
        inflight.delete(key);
      }
    },
  };
}
