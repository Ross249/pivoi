import {
  arbiterModeSchema, captureOptionsSchema, defaultMaxWaitForLoadMs, deviceSchema, score, timestampMs, viewportSchema,
  type ArbiterMode, type CaptureOptions, type SaliencyModel, type Score, type TimestampMs,
} from "@peek/contracts";

export const mobileViewport = viewportSchema.parse({ width: 412, height: 839 });

export interface RunOptions {
  capture: CaptureOptions;
  bothDevices: boolean;
  mode: ArbiterMode;
  saliency: SaliencyModel;
  model: string | undefined;
  directory: string | undefined;
  cassettes: string | undefined;
  record: boolean;
  recapture: boolean;
  filterTailNoise: boolean;
  attentionDecay: boolean;
  open: boolean;
  budgets: { pCLS: Score | undefined; TTFA: TimestampMs | undefined; hijackCount: Score | undefined; churn: Score | undefined };
}

export type Command =
  | { kind: "help" | "version" }
  | { kind: "run"; options: RunOptions }
  | { kind: "review"; bundle: boolean; annotations: string | undefined; corpus: string | undefined; out: string | undefined; port: number; open: boolean }
  | { kind: "diff"; baseline: string; current: string }
  | { kind: "self-verify"; suite: "fast" | "full"; directory: string | undefined };

const values = new Set(["viewport", "device", "throttle", "jev-mode", "out", "cassettes", "saliency", "model", "timeout",
  "max-wait-for-fcp", "max-wait-for-load", "quiet-window", "wait-hidden", "wait-for", "max-pcls", "max-ttfa", "max-hijacks", "max-churn",
  "suite", "port", "corpus", "annotations"]);
const booleans = new Set(["offline-jev", "record", "recapture", "filter-tail-noise", "attention-decay", "open", "no-open", "bundle"]);

function number(value: string | undefined, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value) || !Number.isFinite(Number(value))) {
    throw Error(`Expected a finite nonnegative number, received ${value}.`);
  }
  return Number(value);
}

function optionalBudget<T>(value: string | undefined, parse: (value: unknown) => T): T | undefined {
  return value === undefined ? undefined : parse(number(value));
}

export function parseArguments(argv: readonly string[]): Command {
  if (!argv.length || argv.includes("--help") || argv[0] === "help") return { kind: "help" };
  if (argv.length === 1 && ["--version", "-v"].includes(argv[0] ?? "")) return { kind: "version" };
  const input = [...argv];
  const first = input[0] ?? "";
  const aliases = ["run", "diff", "self-verify", "review"];
  const kind = aliases.includes(first) ? input.shift() : first.startsWith("http://") || first.startsWith("https://") ? "run" : undefined;
  if (!kind) throw Error(`Unknown command ${first}. Run peek --help.`);
  const flags = new Map<string, string>();
  const positional: string[] = [];
  while (input.length) {
    const argument = input.shift() ?? "";
    if (!argument.startsWith("--")) { positional.push(argument); continue; }
    const separator = argument.indexOf("=");
    const flag = argument.slice(2, separator === -1 ? undefined : separator);
    if (flags.has(flag)) throw Error(`Duplicate option --${flag}.`);
    if (booleans.has(flag) && separator === -1) { flags.set(flag, "true"); continue; }
    if (!values.has(flag)) throw Error(`Unknown option --${flag}.`);
    const value = separator === -1 ? input.shift() : argument.slice(separator + 1);
    if (!value || separator === -1 && value.startsWith("--")) throw Error(`Missing value for --${flag}.`);
    flags.set(flag, value);
  }
  if (kind === "review") {
    const bundle=flags.has("bundle");
    const allowed=bundle?["bundle","out","open","no-open","corpus","annotations"]:["port","open","no-open","corpus","annotations"];
    if(positional.length || [...flags.keys()].some(k=>!allowed.includes(k)) || flags.has("open") && flags.has("no-open")) throw Error("Usage: peek review [--port N] or peek review --bundle [--out FILE]");
    const port=number(flags.get("port"),4173) ?? 4173;
    if (!Number.isSafeInteger(port) || port>65535) throw Error("Invalid review port.");
    return {kind,bundle,annotations:flags.get("annotations"),corpus:flags.get("corpus"),out:flags.get("out"),port,open:flags.has("open") || !flags.has("no-open") && !bundle && process.stdout.isTTY===true};
  }
  if(flags.has("port")||flags.has("bundle")||flags.has("corpus")||flags.has("annotations"))throw Error("Use --port, --bundle, --corpus and --annotations with peek review.");
  if (kind === "diff") {
    const [baseline, current] = positional;
    if (positional.length !== 2 || !baseline || !current || flags.size) throw Error("Usage: peek diff <baseline.json> <current.json>");
    return { kind, baseline, current };
  }
  if (kind === "self-verify") {
    const suite = flags.get("suite") ?? "fast";
    if (positional.length || [...flags.keys()].some(flag => flag !== "suite" && flag !== "out")
      || suite !== "fast" && suite !== "full") throw Error("Usage: peek self-verify [--suite fast|full] [--out directory]");
    return { kind, suite, directory: flags.get("out") };
  }

  const [url] = positional;
  if (!url || positional.length !== 1 || flags.has("suite")) throw Error("Usage: peek run <http(s)://url> [options]");
  const requestedDevice = flags.get("device") ?? (flags.has("viewport") ? "desktop" : "both");
  const bothDevices = requestedDevice === "both";
  const device = bothDevices ? "desktop" : deviceSchema.parse(requestedDevice);
  const dimensions = /^(\d+)x(\d+)$/iu.exec(flags.get("viewport") ?? (device === "mobile" ? `${mobileViewport.width}x${mobileViewport.height}` : "1440x900"));
  if (!dimensions) throw Error("Viewport must be WIDTHxHEIGHT, for example 1440x900.");
  if (flags.has("offline-jev") && flags.has("jev-mode") && flags.get("jev-mode") !== "offline") throw Error("Conflicting Jev modes.");
  if (flags.has("open") && flags.has("no-open")) throw Error("Conflicting report opening options.");
  const mode = arbiterModeSchema.parse(flags.get("jev-mode") ?? "offline");
  if (flags.has("record") && mode !== "live") throw Error("--record requires --jev-mode live.");
  if (flags.has("recapture") && mode !== "replay") throw Error("--recapture requires --jev-mode replay.");
  const saliency = flags.get("saliency") ?? "sum";
  if (saliency !== "sum" && saliency !== "umsi" && saliency !== "heuristic") throw Error("Choose sum, umsi, or heuristic saliency.");
  if (saliency === "heuristic" && flags.has("model")) throw Error("--model requires SUM or UMSI++ saliency.");
  const maxHijacks = number(flags.get("max-hijacks"));
  if (maxHijacks !== undefined && !Number.isSafeInteger(maxHijacks)) throw Error("--max-hijacks requires an integer.");
  const throttle = flags.get("throttle") ?? "none";
  const timeoutMs = number(flags.get("timeout")), maxWaitForLoadMs = number(flags.get("max-wait-for-load"));
  const maxWaitForFcpMs = number(flags.get("max-wait-for-fcp"));
  const defaultQuiet = Math.min(1150, timeoutMs ?? maxWaitForLoadMs ?? defaultMaxWaitForLoadMs);
  const hidden = flags.get("wait-hidden"), visible = flags.get("wait-for");
  if (hidden && visible) throw Error("Choose one readiness signal: --wait-hidden or --wait-for.");
  return {
    kind: "run",
    options: {
      bothDevices,
      capture: captureOptionsSchema.parse({
        url, device, viewport: { width: Number(dimensions[1]), height: Number(dimensions[2]) },
        throttle, quietMs: number(flags.get("quiet-window"), defaultQuiet), timeoutMs, maxWaitForLoadMs, maxWaitForFcpMs,
        ...(hidden || visible ? { wait: { state: hidden ? "hidden" : "visible", selector: hidden ?? visible } } : {}),
      }),
      mode, saliency, model: flags.get("model"), directory: flags.get("out"), cassettes: flags.get("cassettes"),
      record: flags.has("record"), recapture: flags.has("recapture"),
      filterTailNoise: flags.has("filter-tail-noise"), attentionDecay: flags.has("attention-decay"),
      open: flags.has("open") || !flags.has("no-open") && process.stdout.isTTY === true,
      budgets: { pCLS: optionalBudget(flags.get("max-pcls"), score), TTFA: optionalBudget(flags.get("max-ttfa"), timestampMs),
        hijackCount: maxHijacks === undefined ? undefined : score(maxHijacks), churn: optionalBudget(flags.get("max-churn"), score) },
    },
  };
}
