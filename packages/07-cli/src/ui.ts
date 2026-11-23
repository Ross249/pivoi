import { readyWindowMs, type ArbiterMode, type AuditProgress, type CaptureOptions, type Count, type TimestampMs } from "@peek/contracts";

export interface CheckItem {
  label: string;
  detail: string;
  status: "ok" | "missing" | "optional";
  required: boolean;
  hint?: string;
}

export interface CheckReport {
  items: readonly CheckItem[];
  ready: boolean;
  setupHint?: string;
}

export interface TerminalPort {
  readonly isTTY: boolean;
  columns(): Count;
  rows(): Count;
  write(chunk: string): void;
  interval(ms: TimestampMs, callback: () => void): () => void;
  onInterrupt(callback: () => void): () => void;
}

export interface SummaryRow {
  device: string;
  ok: boolean;
  text: string;
}

export interface ProcessUi {
  readonly interactive: boolean;
  start(): void;
  beginDevice(capture: CaptureOptions): void;
  update(capture: CaptureOptions, event: AuditProgress): void;
  finishDevice(device: string, detail: string, ok: boolean): void;
  writing(): void;
  stop(): void;
  signOff(targetUrl: string, mode: ArbiterMode, savedPath: string, rows: readonly SummaryRow[]): string;
}

const canvasWidth = 80;
const canvasHeight = 24;
const logo = [
  "    ____   ____ _    __ ____   ____",
  "   / __ \\ /  _/| |  / // __ \\ /  _/",
  "  / /_/ / / /  | | / // / / / / /  ",
  " / ____/_/ /   | |/ // /_/ /_/ /   ",
  "/_/    /___/   |___/ \\____//___/   ",
];
const logoWidth = Math.max(...logo.map((line) => line.length));
const spinnerChars = ["|", "/", "-", "\\"];
const waveChars = [" ", ".", ":", "-", "=", "+", "*", "#"];

type Tone = "paper" | "faint" | "rule" | "dim" | "mid" | "body" | "ink";

interface Palette {
  paper: string;
  tones: Record<Tone, string>;
}

interface Cell {
  ch: string;
  fg: Tone;
  bg: Tone;
  bold: boolean;
}

function createPalette(dark: boolean): Palette {
  const ramp = (weight: number) => {
    const gray = Math.round(255 * (dark ? weight : 1 - weight));
    return `${gray};${gray};${gray}`;
  };
  return {
    paper: ramp(0),
    tones: {
      paper: ramp(0), faint: ramp(0.3), rule: ramp(0.45), dim: ramp(0.59),
      mid: ramp(0.68), body: ramp(0.84), ink: ramp(1),
    },
  };
}

export function supportsProcessUi(terminal?: TerminalPort): boolean {
  return terminal?.isTTY === true && terminal.columns() >= canvasWidth && terminal.rows() >= canvasHeight;
}

function dots(label: string, value: string, width: number): string {
  const gap = Math.max(2, width - label.length - value.length - 2);
  return `${label} ${".".repeat(gap)} `;
}

function asciiBar(ratio: number, width: number): string {
  const inner = Math.max(2, width - 2);
  const clamped = Math.max(0, Math.min(1, ratio));
  const fill = Math.round(clamped * inner);
  return `[${"=".repeat(Math.max(0, fill - 1))}${fill > 0 ? ">" : ""}${" ".repeat(inner - fill)}]`;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`;
}

function formatSec(ms: number): string {
  return `${Number((ms / 1000).toFixed(1))}s`;
}

function modeTag(mode: ArbiterMode): string {
  return mode === "live" ? "jev-on" : mode === "replay" ? "replay" : "no-jev";
}

function modeBadge(mode: ArbiterMode): string {
  return mode === "live" ? " JEV ON " : mode === "replay" ? " REPLAY " : " JEV OFF ";
}

class Canvas {
  private cells: Cell[] = [];
  private shown: Cell[] | undefined;

  constructor() {
    this.clear();
  }

  clear(): void {
    this.cells = Array.from({ length: canvasWidth * canvasHeight }, () => ({
      ch: " ",
      fg: "body",
      bg: "paper",
      bold: false,
    }));
  }

  resetDiff(): void {
    this.shown = undefined;
  }

  put(x: number, y: number, ch: string, fg: Tone, bg: Tone = "paper", bold = false): void {
    if (x < 0 || y < 0 || x >= canvasWidth || y >= canvasHeight) return;
    this.cells[y * canvasWidth + x] = { ch, fg, bg, bold };
  }

  text(x: number, y: number, value: string, fg: Tone, bg: Tone = "paper", bold = false): void {
    let cursor = x;
    for (const ch of value) {
      this.put(cursor, y, ch, fg, bg, bold);
      cursor++;
    }
  }

  centered(y: number, value: string, fg: Tone, bold = false): void {
    this.text(Math.floor((canvasWidth - value.length) / 2), y, value, fg, "paper", bold);
  }

  diff(palette: Palette, originX: number, originY: number): string {
    let out = "";
    let pen: Cell | undefined;
    let writeAt = -1;
    for (let i = 0; i < this.cells.length; i++) {
      const cell = this.cells[i]!;
      const prev = this.shown?.[i];
      if (prev && prev.ch === cell.ch && prev.fg === cell.fg && prev.bg === cell.bg && prev.bold === cell.bold) {
        continue;
      }
      const row = originY + Math.floor(i / canvasWidth) + 1;
      const col = originX + (i % canvasWidth) + 1;
      if (writeAt !== i) out += `\x1b[${row};${col}H`;
      if (!pen || pen.bold !== cell.bold) out += cell.bold ? "\x1b[1m" : "\x1b[22m";
      if (!pen || pen.fg !== cell.fg) out += `\x1b[38;2;${palette.tones[cell.fg]}m`;
      if (!pen || pen.bg !== cell.bg) out += `\x1b[48;2;${palette.tones[cell.bg]}m`;
      out += cell.ch;
      pen = cell;
      writeAt = i % canvasWidth === canvasWidth - 1 ? -1 : i + 1;
    }
    this.shown = this.cells.map((cell) => ({ ...cell }));
    return out ? `${out}\x1b[0m` : "";
  }
}

function fillScreen(palette: Palette, cols: number, rows: number): string {
  const blank = " ".repeat(Math.max(canvasWidth, cols));
  let out = `\x1b[0m\x1b[48;2;${palette.paper}m\x1b[2J`;
  for (let y = 0; y < Math.max(canvasHeight, rows); y++) {
    out += `\x1b[${y + 1};1H${blank}`;
  }
  return out;
}

function drawLockup(canvas: Canvas, tag: string): void {
  const headerText = "Pivoi · visual attention audit";
  const ruleWidth = 66;
  const side = Math.floor((ruleWidth - headerText.length - 4) / 2);
  const header = `${"─".repeat(side)}  ${headerText}  ${"─".repeat(ruleWidth - headerText.length - 4 - side)}`;
  const headerX = Math.floor((canvasWidth - header.length) / 2);
  canvas.text(headerX, 0, header, "dim");
  canvas.text(headerX + side + 2, 0, headerText, "body", "paper", true);

  const logoX = Math.floor((canvasWidth - logoWidth) / 2);
  for (const [index, line] of logo.entries()) {
    canvas.text(logoX, 2 + index, line, "ink", "paper", true);
  }
  const subRow = 8;
  const subX = Math.floor((canvasWidth - ruleWidth) / 2);
  canvas.text(subX, subRow, "─".repeat(ruleWidth), "rule");
  canvas.text(subX + 2, subRow, "  cold-start capture  ", "mid");
  const rightTag = `  ${tag}  `;
  canvas.text(subX + ruleWidth - rightTag.length - 2, subRow, rightTag, "ink", "paper", true);
}

interface StepView {
  key: string;
  label: string;
  state: "pending" | "active" | "done" | "failed";
  detail: string;
  ratio: number;
}

/** Create the monochrome nospeaker-inspired process UI with automatic plain fallback. */
export function createProcessUi(config: {
  url: string;
  mode: ArbiterMode;
  bothDevices: boolean;
  primaryDevice: string;
  replaying?: boolean;
  viewportLabel: string;
  plain: boolean;
  dark: boolean;
  terminal?: TerminalPort | undefined;
}): ProcessUi {
  const terminal = config.terminal;
  let canRender = !config.plain && supportsProcessUi(terminal);
  const palette = createPalette(config.dark);
  const canvas = new Canvas();
  const browser: StepView = {
    key: "browser", label: config.replaying ? "capture cassette" : "chromium browser",
    state: "pending", detail: "pending", ratio: 0,
  };
  const steps: StepView[] = [
    browser,
    { key: config.primaryDevice, label: `${config.primaryDevice} ${config.viewportLabel}`, state: "pending", detail: "pending", ratio: 0 },
    ...(config.bothDevices
      ? [{ key: "mobile", label: "mobile 412x839", state: "pending" as const, detail: "pending", ratio: 0 }]
      : []),
    { key: "report", label: "report + filmstrip", state: "pending", detail: "pending", ratio: 0 },
  ];

  let activeStage = "STARTING";
  let activeDevice = config.primaryDevice;
  let activeTimer = "0.0s";
  let activeStepNumber = 1;
  let tick = 0;
  let active = false;
  let lastCols = 0;
  let lastRows = 0;
  let stopTimer: (() => void) | undefined;
  let stopSignal: (() => void) | undefined;

  const findStep = (device: string): StepView =>
    steps.find((step) => step.key === device) ?? steps[0]!;

  function renderFrame(): void {
    if (!active || !terminal) return;
    const cols = terminal.columns();
    const rows = terminal.rows();
    if (cols < canvasWidth || rows < canvasHeight) {
      canRender = false;
      restore();
      return;
    }
    let prefix = "";
    if (cols !== lastCols || rows !== lastRows) {
      prefix = fillScreen(palette, cols, rows);
      lastCols = cols;
      lastRows = rows;
      canvas.resetDiff();
    }
    canvas.clear();
    drawLockup(canvas, modeTag(config.mode));

    const left = 7;
    const cmdFlag = config.mode === "live" ? "ON" : config.mode === "replay" ? "replay" : "OFF";
    canvas.text(left, 10, "$", "mid");
    canvas.text(left + 2, 10, truncate(`pivoi ${config.url} --jev-mode=${cmdFlag}`, 62), "ink", "paper", true);

    for (const [index, step] of steps.entries()) {
      const y = 12 + index;
      const rowWidth = 64;
      if (step.state === "active") {
        const spin = spinnerChars[tick % spinnerChars.length] ?? "|";
        const bar = asciiBar(step.ratio, 20);
        const prefixText = `${truncate(step.label, 18).padEnd(18)} ${bar} `;
        const rightText = `${truncate(step.detail, rowWidth - prefixText.length - 2)} ${spin}`;
        canvas.text(left + 2, y, prefixText, "body");
        canvas.text(left + 2 + prefixText.length, y, rightText, "ink", "paper", true);
      } else {
        const value = truncate(step.detail, 30);
        const line = dots(step.label, value, rowWidth);
        canvas.text(left + 2, y, line, step.state === "pending" ? "dim" : "mid");
        canvas.text(
          left + 2 + line.length,
          y,
          value,
          step.state === "pending" ? "dim" : "ink",
          "paper",
          step.state !== "pending",
        );
      }
    }

    const waveY = 18;
    for (let x = 0; x < 66; x++) {
      const phase = (Math.sin(x * 0.28 - tick * 0.45) + 1) * 0.5;
      const glyph = waveChars[Math.min(waveChars.length - 1, Math.floor(phase * waveChars.length))] ?? ".";
      canvas.put(left + x, waveY, glyph === " " ? "·" : glyph, glyph === " " ? "faint" : "dim");
    }

    const badge = ` ${String(activeStepNumber).padStart(2, "0")}/${String(steps.length).padStart(2, "0")} `;
    canvas.text(2, 21, badge, "paper", "ink", true);
    canvas.text(2 + badge.length + 1, 21, ` ${activeStage} `, "paper", "ink", true);
    canvas.text(24, 21, activeDevice.padEnd(9), "dim");
    canvas.text(35, 21, truncate(activeTimer, 20), "body");
    const chip = modeBadge(config.mode);
    canvas.text(canvasWidth - 2 - chip.length, 21, chip, "paper", "ink", true);
    canvas.centered(22, "ctrl-c abort  ·  --plain raw logs  ·  --dark invert", "faint");

    const originX = Math.max(0, Math.floor((cols - canvasWidth) / 2));
    const originY = Math.max(0, Math.floor((rows - canvasHeight) / 2));
    const frame = prefix + canvas.diff(palette, originX, originY);
    if (frame) terminal.write(frame);
  }

  function restore(): void {
    if (!active || !terminal) return;
    active = false;
    stopTimer?.();
    stopTimer = undefined;
    stopSignal?.();
    stopSignal = undefined;
    terminal.write("\x1b[0m\x1b[2J\x1b[?25h\x1b[?1049l");
  }

  return {
    get interactive() { return canRender; },
    start() {
      if (!canRender || !terminal || active) return;
      active = true;
      terminal.write("\x1b[?1049h\x1b[?25l");
      stopSignal = terminal.onInterrupt(restore);
      renderFrame();
      stopTimer = terminal.interval(120 as TimestampMs, () => {
        tick++;
        renderFrame();
      });
    },
    beginDevice(capture) {
      const step = findStep(capture.device ?? "desktop");
      step.state = "active";
      step.detail = "launching";
      if (browser.state === "pending") {
        browser.state = "active";
        browser.detail = config.replaying ? "opening" : "launching";
      }
      step.ratio = 0.08;
      activeDevice = capture.device ?? "desktop";
      activeStage = "CAPTURING";
      activeTimer = "0.0s";
      activeStepNumber = Math.max(1, steps.indexOf(step) + 1);
      renderFrame();
    },
    update(capture, event) {
      const step = findStep(capture.device ?? "desktop");
      step.state = "active";
      browser.state = "done";
      browser.detail = "ok";
      if (event.phase === "scoring") {
        activeStage = "SCORING";
        step.ratio = 0.85;
        step.detail = `${event.frames} frames · ${event.endedBy}`;
        activeTimer = `${event.frames} frames`;
      } else {
        const ratio = event.limitMs > 0 ? Math.min(0.78, Math.max(0.1, event.elapsedMs / event.limitMs)) : 0.35;
        step.ratio = event.phase === "ready" ? 0.72 : ratio;
        activeStage = event.phase === "ready" ? "READY" : event.phase === "loading" ? "LOADING" : "CAPTURING";
        activeTimer = `${formatSec(event.elapsedMs)} / ${formatSec(event.limitMs)}`;
        const detail =
          event.phase === "ready"
            ? `ready ${formatSec(readyWindowMs)} tail`
            : event.overlay
              ? `overlay · ${activeTimer}`
              : event.assets
                ? `${event.assets} assets · ${activeTimer}`
                : activeTimer;
        step.detail = detail;
      }
      renderFrame();
    },
    finishDevice(device, detail, ok) {
      const step = findStep(device);
      if (browser.state === "active") {
        browser.state = ok ? "done" : "failed";
        browser.detail = ok ? "ok" : "failed";
      }
      step.state = ok ? "done" : "failed";
      step.ratio = 1;
      step.detail = detail;
      renderFrame();
    },
    writing() {
      const step = findStep("report");
      step.state = "active";
      step.ratio = 0.6;
      step.detail = "rendering html + filmstrip";
      activeStage = "WRITING";
      activeDevice = "report";
      activeStepNumber = steps.length;
      renderFrame();
    },
    stop() {
      restore();
    },
    signOff(targetUrl, mode, savedPath, rows) {
      const bold = "\x1b[1m";
      const dim = "\x1b[2m";
      const reset = "\x1b[0m";
      const tag = modeTag(mode);
      const lines: string[] = [""];
      for (const line of logo) lines.push(`  ${bold}${line}${reset}`);
      lines.push(`  ${dim}${" ".repeat(Math.max(0, logoWidth - tag.length))}${tag}${reset}`);
      lines.push("");
      lines.push(`  ${dim}target${reset}   ${bold}${targetUrl}${reset}`);
      for (const row of rows) {
        lines.push(`  ${dim}${row.device.padEnd(8)}${reset} ${row.ok ? bold : dim}${row.text}${reset}`);
      }
      lines.push(`  ${dim}saved${reset}    ${savedPath}`);
      lines.push("");
      return `${lines.join("\n")}\n`;
    },
  };
}

/** Render the monochrome nospeaker-inspired dependency checklist for pivoi check. */
export function renderCheckReport(report: CheckReport, options: { plain: boolean; tty: boolean; dark: boolean }): string {
  const styled = options.tty && !options.plain;
  const bold = styled ? "\x1b[1m" : "";
  const dim = styled ? "\x1b[2m" : "";
  const palette = createPalette(options.dark);
  const base = styled ? `\x1b[38;2;${palette.tones.ink};48;2;${palette.paper}m` : "";
  const invert = styled ? "\x1b[7;1m" : "[";
  const invertEnd = styled ? "\x1b[0m" : "]";
  const reset = styled ? "\x1b[0m" : "";
  const lines: string[] = [];

  if (styled) {
    lines.push("");
    for (const line of logo) lines.push(`  ${bold}${line}${reset}`);
    lines.push(`  ${dim}${"─".repeat(logoWidth - 9)}  check  ─${reset}`);
    lines.push("");
  } else {
    lines.push("Pivoi · environment check");
  }

  for (const item of report.items) {
    const statusText = item.status === "ok" ? "ok" : item.status === "missing" ? "missing" : "optional";
    const right = `${item.detail} · ${statusText}`;
    const leader = dots(item.label, right, 60);
    const tone = item.status === "missing" ? bold : item.status === "optional" ? dim : "";
    lines.push(`  ${dim}${leader}${reset}${tone}${right}${reset}`);
    if (item.hint) {
      lines.push(`    ${dim}→ ${item.hint}${reset}`);
    }
  }

  lines.push("");
  if (report.ready) {
    lines.push(`  ${invert} READY ${invertEnd}  ${dim}run:${reset} ${bold}npx @jimluo/pivoi example.com${reset}`);
  } else {
    const hint = report.setupHint ?? "npx @jimluo/pivoi check --setup";
    lines.push(`  ${invert} SETUP NEEDED ${invertEnd}  ${dim}run:${reset} ${bold}${hint}${reset}`);
  }
  lines.push("");
  return `${lines.map(line => styled ? `${base}${line.replaceAll(reset, reset + base)}${reset}` : line).join("\n")}\n`;
}
