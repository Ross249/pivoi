import { captureLimitMs, errorMessage, timestampMs, type CaptureOptions, type Result, type TimeSeriesMetrics } from "@peek/contracts";
import { runAudit } from "@peek/orchestrator";
import { readReport, writeAuditReports } from "@peek/reporter";
import { mobileViewport, parseArguments, type RunOptions } from "./args.ts";
import { progressPrinter } from "./progress.ts";

export type { RunOptions } from "./args.ts";
export type ExitCode = 0 | 1 | 2;
type Ports = Parameters<typeof runAudit>[0];

interface Environment {
  version: string;
  directory(): string;
  ports(options: RunOptions): Ports;
  stdout(value: string): void;
  stderr(value: string): void;
  open(path: string): Promise<Result<true>>;
  review(options: Extract<ReturnType<typeof parseArguments>, {kind:"review"}>): Promise<ExitCode>;
  verify(suite: "fast" | "full", directory: string | undefined): Promise<ExitCode>;
}

const usage = `peek · Cold-start visual attention audit

Usage
  peek run <url> [options]
  peek diff <baseline.json> <current.json>
  peek review [--corpus DIRECTORY] [--port 4173] [--no-open]
  peek review --annotations REVIEWED.jsonl [--port 4173]
  peek review --bundle [--annotations REVIEWED.jsonl] [--corpus DIRECTORY] [--out review.html]
  peek self-verify [--suite fast|full] [--out directory]

Run options
  --device both|desktop|mobile   Default: both, desktop 1440x900 and Pixel 7 412x839
  --viewport WIDTHxHEIGHT    One custom viewport (desktop unless --device is given)
  --throttle none|4g         Network and CPU profile (default none)
  --jev-mode offline|live|replay
  --saliency sum|umsi|heuristic
  --model FILE               Local ONNX graph for the selected model
  --cassettes DIRECTORY      Capture and Jev recordings directory
  --record                   Save capture and validated live Jev responses
  --recapture                In replay mode, fetch the site (Jev still replays)
  --quiet-window MS          Network/CPU quiet window, 100–5000 (default 1150)
  --max-wait-for-load MS     Total capture limit, 500–120000 (default 60000)
  --max-wait-for-fcp MS      First-paint limit, 100–120000 (default 15000;
                             20000 on 4g without --timeout, always capped at total limit)
  --timeout MS               Override the total capture limit, 500–120000
  --wait-hidden SELECTOR     Observe a visible loader until it disappears
  --wait-for SELECTOR        Observe until a matching element becomes visible
                             After readiness, observe up to 3s within the total limit
  --filter-tail-noise        Drop sub-threshold micro-flicker frames after readiness (off by default)
  --attention-decay          Apply bounded temporal habituation to prolonged static hotspots (off by default)
  --out DIRECTORY            Report output directory
  --open | --no-open         Open the HTML report (default on interactive terminals)
  --max-pcls N --max-ttfa MS --max-hijacks N --max-churn N

Exit status
  0  Success
  1  Input, runtime, or verification failure
  2  A report was written and a requested metric budget was exceeded
`;

function exceeded(budgets: RunOptions["budgets"], values: TimeSeriesMetrics): string[] {
  return (Object.keys(budgets) as Array<keyof typeof budgets>).flatMap(metric => {
    const limit = budgets[metric];
    const value = values[metric];
    return limit !== undefined && (value === null || value > limit)
      ? [`${metric} ${value ?? "unobserved"} (budget ${limit})`] : [];
  });
}

export async function main(argv: readonly string[], env: Environment): Promise<ExitCode> {
  try {
    const command = parseArguments(argv);
    if (command.kind === "help") { env.stdout(usage); return 0; }
    if (command.kind === "version") { env.stdout(`${env.version}\n`); return 0; }
    if (command.kind === "review") return await env.review(command);
    if (command.kind === "self-verify") return await env.verify(command.suite, command.directory);
    if (command.kind === "diff") {
      const [baseline, current] = await Promise.all([readReport(command.baseline), readReport(command.current)]);
      if (!baseline.ok || !current.ok) throw Error(!baseline.ok ? baseline.error.message : current.ok ? "" : current.error.message);
      const diff = (["pCLS", "TTFA", "hijackCount", "churn"] as const).map(metric => {
        const a = baseline.value.metrics[metric], b = current.value.metrics[metric];
        return [metric, { baseline: a, current: b, delta: a === null || b === null ? null : b - a }];
      });
      env.stdout(JSON.stringify(Object.fromEntries(diff), null, 2) + "\n");
      return 0;
    }
    if (command.kind !== "run") throw Error("Unrecognized command.");
    const { options } = command;
    const directory = options.directory ?? env.directory();
    const ports = env.ports(options);
    const auditDevice = (capture: CaptureOptions) => {
      const status = (text: string) => env.stderr(`[${capture.device}] ${text}\n`);
      status(`${options.mode === "replay" && !options.recapture ? "Replaying" : "Starting cold capture"} · ${capture.viewport.width}×${capture.viewport.height}`);
      return runAudit(ports, capture, options.mode,
        timestampMs(captureLimitMs(capture) + (options.saliency === "heuristic" ? 15_000 : 65_000)),
        progressPrinter(capture, status));
    };
    const primary = await auditDevice(options.capture);
    const mobile = options.bothDevices ? await auditDevice({ ...options.capture, device: "mobile", viewport: mobileViewport }) : undefined;
    const saved = await writeAuditReports(directory, primary, mobile);
    if (!saved.ok) throw Error(`${saved.error.code} ${saved.error.message}`);
    env.stdout(`peek wrote ${saved.value}\n`);
    let code: ExitCode = 0;
    for (const [device, audit] of [[options.capture.device, primary], ["mobile", mobile]] as const) {
      if (!audit) continue;
      if (!audit.report.ok) {
        env.stderr(`[${device}] ${audit.report.error.code} ${audit.report.error.message}\n`);
        code = 1;
        continue;
      }
      const { metrics } = audit.report.value;
      env.stdout(`[${device}] TTFA ${metrics.TTFA === null ? "unobserved" : `${Math.round(metrics.TTFA)} ms`} · pCLS ${metrics.pCLS.toFixed(3)} · hijacks ${metrics.hijackCount} · churn ${metrics.churn.toFixed(2)}\n`);
      const limits = exceeded(options.budgets, metrics);
      if (limits.length) {
        env.stderr(`[${device}] Budget exceeded · ${limits.join(" · ")}\n`);
        if (!code) code = 2;
      }
    }
    if (options.open && (primary.report.ok || mobile?.report.ok)) {
      const result = await env.open(saved.value);
      if (!result.ok) {
        env.stderr(`${result.error.message}\n`);
        if (code === 0) return 1;
      }
    }
    return code;
  } catch (error) {
    env.stderr(`${errorMessage(error)}\n`);
    return 1;
  }
}
