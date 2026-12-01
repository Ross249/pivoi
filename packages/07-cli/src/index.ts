import {
  captureLimitMs,
  errorMessage,
  timestampMs,
  type TimeSeriesMetrics,
  type CaptureOptions,
  type Result,
} from "@pivoi/contracts";
import { runAudit } from "@pivoi/orchestrator";
import { writeAuditReports } from "@pivoi/reporter";
import { mobileViewport, parseArguments, type RunOptions } from "./args.ts";
import { formatRunFolderName } from "./output-dir.ts";
import { compareReports, formatDiffMarkdown, inspectReportFrame } from "./diff.ts";
import { formatSummaryMarkdown, summarizeRun } from "./summary.ts";
import { progressPrinter } from "./progress.ts";
import { createProcessUi, renderCheckReport, supportsProcessUi, type CheckReport, type SummaryRow, type TerminalPort } from "./ui.ts";

export { compareReports, formatRunFolderName, inspectReportFrame, parseArguments };
export type { RunOptions } from "./args.ts";
export type { CheckItem, CheckReport, TerminalPort } from "./ui.ts";
export type ExitCode = 0 | 1 | 2;
type Ports = Parameters<typeof runAudit>[0];

interface Environment {
  version: string;
  directory(options: RunOptions): string;
  ports(options: RunOptions): Ports | Promise<Ports>;
  stdout(value: string): void;
  stderr(value: string): void;
  open(path: string): Promise<Result<true>>;
  check?(setup: boolean, withModel: boolean): Promise<CheckReport>;
  terminal?: TerminalPort;
  mcp?(): Promise<void>;
  review(options: Extract<ReturnType<typeof parseArguments>, { kind: "review" }>): Promise<ExitCode>;
  verify(suite: "fast" | "full", directory: string | undefined): Promise<ExitCode>;
}

const usage = `Pivoi · Visual attention audit for web pages

Usage
  pivoi <url> [options]
  pivoi check [--setup [--with-model]]
  pivoi diff <baseline> <current> [--format human|json|md]
  pivoi mcp

Examples
  pivoi example.com
  pivoi localhost:3000
  pivoi :5173
  pivoi https://localhost:3000

Options
  --jev-mode=OFF|ON      Use Jev API arbitration (default: OFF)
  --device <mode>        both | desktop | mobile (default: both)
  --viewport <WxH>       Custom viewport, e.g. 1440x900
  --throttle <mode>      none | 4g (default: none)
  --timeout <ms>         Max wait time in ms (default: 60000)
  --out <path>           Output .html file or folder (default: ~/Downloads/pivoi/<time>_<site>-<run-id>.html)
  --artifacts            Also save data/ (report.json, filmstrip, traces) in a folder
  --no-open              Do not open the HTML report automatically
  --format <format>      human (default) | json | md
  --plain                Plain text progress output
  -h, --help             Show this help
  -v, --version          Show version

Environment
  export JEV_API_KEY=... Required only when --jev-mode=ON
`;

function formatMetrics(metrics: Pick<TimeSeriesMetrics, "TTFA" | "pCLS" | "hijackCount" | "churn">): string {
  return `TTFA ${metrics.TTFA === null ? "unobserved" : `${Math.round(metrics.TTFA)} ms`} · pCLS ${metrics.pCLS.toFixed(3)} · hijacks ${metrics.hijackCount} · churn ${metrics.churn.toFixed(2)}`;
}

export async function main(argv: readonly string[], env: Environment): Promise<ExitCode> {
  try {
    const command = parseArguments(argv);
    if (command.kind === "help") {
      env.stdout(usage);
      return 0;
    }
    if (command.kind === "version") {
      env.stdout(`${env.version}\n`);
      return 0;
    }
    if (command.kind === "check") {
      if (!env.check) throw new Error("Environment check is unavailable.");
      const report = await env.check(command.setup, command.withModel);
      env.stdout(
        renderCheckReport(report, {
          plain: command.plain,
          tty: supportsProcessUi(env.terminal),
        }),
      );
      return report.ready ? 0 : 1;
    }
    if (command.kind === "mcp") {
      if (!env.mcp) throw new Error("MCP server is unavailable.");
      await env.mcp();
      return 0;
    }
    if (command.kind === "review") return await env.review(command);
    if (command.kind === "self-verify") return await env.verify(command.suite, command.directory);
    if (command.kind === "diff") {
      const diff = await compareReports(command.baseline, command.current);
      env.stdout(command.format === "md" ? formatDiffMarkdown(diff)
        : JSON.stringify(diff, null, command.format === "human" ? 2 : undefined) + "\n");
      return 0;
    }
    if (command.kind !== "run") throw new Error("Unrecognized command.");

    const { code, summary } = await executeAudit(command.options, env);
    if (command.options.format === "json") env.stdout(JSON.stringify(summary) + "\n");
    if (command.options.format === "md") env.stdout(formatSummaryMarkdown(summary));
    return code;
  } catch (error) {
    env.stderr(`${errorMessage(error)}\n`);
    return 1;
  }
}

export async function executeAudit(options: RunOptions, env: Environment) {
  const directory = options.directory ?? env.directory(options);
  const ports = await env.ports(options);
  const ui = createProcessUi({
    url: options.capture.url,
    mode: options.mode,
    bothDevices: options.bothDevices,
    primaryDevice: options.capture.device ?? "desktop",
    replaying: options.mode === "replay" && !options.recapture,
    artifacts: options.artifacts,
    viewportLabel: `${options.capture.viewport.width}x${options.capture.viewport.height}`,
    plain: options.plain,
    terminal: env.terminal,
  });

  const auditDevice = async (capture: CaptureOptions) => {
    const device = capture.device ?? "desktop";
    if (ui.interactive) {
      ui.beginDevice(capture);
    } else {
      const status = (text: string) => env.stderr(`[${device}] ${text}\n`);
      status(
        `${options.mode === "replay" && !options.recapture ? "Replaying" : "Starting cold capture"} · ${capture.viewport.width}×${capture.viewport.height}`,
      );
    }
    const plainProgress = progressPrinter(capture, text => env.stderr(`[${device}] ${text}\n`));
    const onProgress: typeof plainProgress = event => {
      if (ui.interactive) ui.update(capture, event);
      if (!ui.interactive) plainProgress(event);
    };
    const result = await runAudit(
      ports,
      capture,
      options.mode,
      timestampMs(captureLimitMs(capture) + (options.saliency === "heuristic" ? 15_000 : 65_000)),
      onProgress,
    );
    if (ui.interactive) {
      ui.finishDevice(
        device,
        result.report.ok ? `done (${result.report.value.frames.length} frames)` : result.report.error.code,
        result.report.ok,
      );
    }
    return result;
  };

  let primary: Awaited<ReturnType<typeof auditDevice>>;
  let mobile: Awaited<ReturnType<typeof auditDevice>> | undefined;
  let saved: Result<string>;
  try {
    ui.start();
    primary = await auditDevice(options.capture);
    mobile = options.bothDevices
      ? await auditDevice({ ...options.capture, device: "mobile", viewport: mobileViewport })
      : undefined;
    if (ui.interactive) ui.writing();
    saved = await writeAuditReports(directory, { [options.capture.device ?? "desktop"]: primary, ...(mobile ? { mobile } : {}) }, { artifacts: options.artifacts });
  } finally {
    ui.stop();
    await ports.saliency.close?.();
  }

  if (!saved.ok) throw new Error(`${saved.error.code} ${saved.error.message}`);

  const summary = summarizeRun(options, saved.value, {
    [options.capture.device ?? "desktop"]: primary.report, ...(mobile ? { mobile: mobile.report } : {}),
  });
  let code: ExitCode = 0;
  const summaryRows: SummaryRow[] = [];
  for (const [device, entry] of Object.entries(summary.devices)) {
    if (!entry) continue;
    if (entry.status === "error") {
      const message = `${entry.error.code} ${entry.error.message}`;
      summaryRows.push({ device, ok: false, text: message });
      if (!ui.interactive) env.stderr(`[${device}] ${message}\n`);
      code = 1;
      continue;
    }
    const line = formatMetrics(entry.metrics);
    const failures = summary.budgetFailures.filter(failure => failure.device === device);
    summaryRows.push({ device, ok: !failures.length, text: failures.length ? `${line} · budget exceeded` : line });
    if (!ui.interactive && options.format === "human") env.stdout(`[${device}] ${line}\n`);
    if (failures.length) {
      const details = failures.map(({ metric, value, limit }) => `${metric} ${value ?? "unobserved"} (budget ${limit})`);
      env.stderr(`[${device}] Budget exceeded · ${details.join(" · ")}\n`);
      if (!code) code = 2;
    }
  }

  const hasReport = primary.report.ok || mobile?.report.ok === true;
  const outputFile = saved.value;
  if (options.format === "human") env.stdout(ui.interactive
    ? ui.signOff(options.capture.url, options.mode, outputFile, summaryRows)
    : `pivoi wrote ${outputFile}\n`);

  if (options.open && hasReport) {
    const result = await env.open(outputFile);
    if (!result.ok) {
      env.stderr(`${result.error.message}\n`);
      if (code === 0) code = 1;
    }
  }
  return { code, summary };
}
