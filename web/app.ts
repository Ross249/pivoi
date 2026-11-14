import type { Audit, AuditConfig, AuditPair, Device } from "../src/types";
import { createInspector, type Inspector } from "./inspector";
import { api, element } from "./ui";

const $ = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing interface element: ${id}`);
  return node as T;
};
const field = (id: string) => $<HTMLInputElement | HTMLSelectElement>(id);
const devices: Device[] = ["desktop", "mobile"];
const inspectors = {} as Record<Device, Inspector>;
const streams = new Map<Device, EventSource>();
let pair: AuditPair | undefined;
let legacy: Audit | undefined;
let activeDevice: Device = "desktop";
let busy = false;
let jevConfigured = false;
let selectionVersion = 0;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let canonicalUrlInput: { raw: string; displayed: string } | undefined;
let urlInputVersion = 0;
field("url").addEventListener("input", () => { canonicalUrlInput = undefined; urlInputVersion++; });

function displayCanonicalUrl(config: AuditConfig, raw?: string): void {
  field("url").value = config.url;
  // Retain the input intent across repeated runs and reopened reports. The API
  // derives fallback permission again from this URL, never from a client flag.
  canonicalUrlInput = config.httpFallbackUrl ? { raw: raw ?? config.httpFallbackUrl.replace(/^http:/, ""), displayed: config.url } : undefined;
}

function toast(message: string): void {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 5000);
}

for (const device of devices) {
  const root = $<HTMLTemplateElement>("report-template").content.firstElementChild!.cloneNode(true) as HTMLElement;
  root.id = `report-panel-${device}`;
  root.setAttribute("role", "tabpanel");
  root.setAttribute("aria-labelledby", `report-tab-${device}`);
  $("report-panels").append(root);
  inspectors[device] = createInspector(root, device, toast);
  inspectors[device].setActive(device === activeDevice);
}

function selectDevice(device: Device, persist = true): void {
  activeDevice = device;
  for (const candidate of devices) {
    const selected = candidate === device;
    const tab = $<HTMLButtonElement>(`report-tab-${candidate}`);
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    inspectors[candidate].setActive(selected);
  }
  if (persist) {
    const url = new URL(location.href);
    if (url.searchParams.has("pair") || url.searchParams.has("audit")) {
      url.searchParams.set("device", device);
      history.replaceState(null, "", url);
    }
  }
}

function setTabStatus(device: Device, status: string): void {
  const tab = $(`report-tab-${device}`);
  tab.setAttribute("aria-description", status);
  tab.title = status;
}

for (const device of devices) {
  const tab = $(`report-tab-${device}`);
  tab.addEventListener("click", () => selectDevice(device));
  tab.addEventListener("keydown", event => {
    const index = devices.indexOf(device);
    const next = event.key === "Home" ? 0 : event.key === "End" ? devices.length - 1 : event.key === "ArrowRight" ? (index + 1) % devices.length : event.key === "ArrowLeft" ? (index + devices.length - 1) % devices.length : undefined;
    if (next === undefined) return;
    event.preventDefault();
    selectDevice(devices[next]);
    $(`report-tab-${devices[next]}`).focus();
  });
}

function showError(message: string): void {
  $("form-error").textContent = message;
  $("form-error").hidden = false;
}

function updateMethodNote(): void {
  $("method-note").textContent = field("analyzer").value === "jev"
    ? "Jev sends selected screenshots and region metadata to TypeSafe's API."
    : "Local contrast and changes. No screenshots are sent to Jev.";
}

function updateReadyField(): void {
  const type = field("ready-type").value;
  $("ready-value-field").hidden = type === "timeout";
  $<HTMLInputElement>("ready-value").required = type !== "timeout";
  $("ready-value-label").textContent = type === "window-flag" ? "Window flag name" : "CSS selector";
  $<HTMLInputElement>("ready-value").placeholder = type === "window-flag" ? "appReady" : "#app-ready";
}

function settingLabel(id: string, value: string): string {
  const milliseconds = Number(value);
  if (["duration", "interval"].includes(id) && Number.isFinite(milliseconds)) {
    if (milliseconds < 1000) return `${milliseconds} ms`;
    const amount = milliseconds >= 60000 ? milliseconds / 60000 : milliseconds / 1000;
    const unit = milliseconds >= 60000 ? "minute" : "second";
    return `${Number(amount.toFixed(3))} ${unit}${amount === 1 ? "" : "s"}`;
  }
  return id === "top-n" ? `Top ${value}` : value;
}

function setSelect(id: string, value: string): void {
  const select = $<HTMLSelectElement>(id);
  if (![...select.options].some(option => option.value === value)) {
    const option = element("option", "", settingLabel(id, value));
    option.value = value;
    select.append(option);
  }
  select.value = value;
}

function fillConfig(config: AuditConfig): void {
  for (const [id, value] of Object.entries({ duration: config.durationMs, interval: config.intervalMs, "top-n": config.topN, analyzer: config.analyzer, "ready-type": config.ready.type })) setSelect(id, String(value));
  field("ready-value").value = config.ready.type === "selector" ? config.ready.selector : config.ready.type === "window-flag" ? config.ready.name : "";
  updateReadyField();
  updateMethodNote();
}

function readConfig(): Omit<AuditConfig, "device" | "network"> {
  const readyType = field("ready-type").value;
  const value = field("ready-value").value.trim();
  const displayed = field("url").value.trim();
  return {
    url: canonicalUrlInput?.displayed === displayed ? canonicalUrlInput.raw : displayed,
    durationMs: Number(field("duration").value),
    intervalMs: Number(field("interval").value),
    topN: Number(field("top-n").value),
    analyzer: field("analyzer").value as AuditConfig["analyzer"],
    ready: readyType === "selector" ? { type: "selector", selector: value } : readyType === "window-flag" ? { type: "window-flag", name: value } : { type: "timeout" },
  };
}

function running(audit: Audit): boolean { return !["complete", "failed"].includes(audit.status); }
function setBusy(value: boolean): void {
  busy = value;
  $<HTMLButtonElement>("analyze").disabled = value;
  $("analyze").textContent = value ? "Running…" : "Analyze ↗";
}

function stopWatching(): void {
  for (const stream of streams.values()) stream.close();
  streams.clear();
  clearTimeout(pollTimer);
  pollTimer = undefined;
}

function updateAudit(audit: Audit): void {
  if (pair) {
    if (pair.audits[audit.config.device].id !== audit.id) return;
    pair.audits[audit.config.device] = audit;
  } else if (legacy?.id === audit.id) legacy = audit;
  else return;
  inspectors[audit.config.device].update(audit);
  setTabStatus(audit.config.device, audit.status === "failed" ? "Failed" : audit.status === "complete" ? "Complete" : audit.status === "queued" ? "Queued" : audit.status === "recording" ? "Recording + analyzing live" : "Finishing analysis");
  if (!running(audit)) { streams.get(audit.config.device)?.close(); streams.delete(audit.config.device); }
  setBusy(pair ? devices.some(device => running(pair!.audits[device])) : Boolean(legacy && running(legacy)));
  if (!busy) stopWatching();
}

function showPair(value: AuditPair): void {
  pair = value;
  legacy = undefined;
  $("reports").hidden = false;
  for (const device of devices) updateAudit(value.audits[device]);
}

function startPolling(version: number): void {
  stopWatching();
  const poll = async () => {
    if (version !== selectionVersion || !busy) return;
    try {
      if (pair) {
        const value = await api<AuditPair>(`/api/audit-pairs/${encodeURIComponent(pair.id)}`);
        if (version !== selectionVersion) return;
        showPair(value);
      } else if (legacy) {
        const value = await api<Audit>(`/api/audits/${encodeURIComponent(legacy.id)}`);
        if (version !== selectionVersion) return;
        updateAudit(value);
      }
    } catch { toast("Connection interrupted. Retrying…"); }
    if (version === selectionVersion && busy) pollTimer = setTimeout(() => { void poll(); }, 1500);
  };
  void poll();
}

function watch(version: number): void {
  stopWatching();
  const audits = pair ? devices.map(device => pair!.audits[device]) : legacy ? [legacy] : [];
  for (const audit of audits) {
    if (!running(audit)) continue;
    const stream = new EventSource(`/api/audits/${encodeURIComponent(audit.id)}/events`);
    streams.set(audit.config.device, stream);
    stream.onmessage = event => {
      if (version !== selectionVersion) return;
      try { updateAudit(JSON.parse(event.data) as Audit); }
      catch { startPolling(version); }
    };
    stream.onerror = () => { if (version === selectionVersion && busy) startPolling(version); };
  }
}

async function openReport(id: string, isPair: boolean): Promise<void> {
  const version = ++selectionVersion;
  stopWatching();
  $("reports").hidden = false;
  const requested = new URLSearchParams(location.search).get("device");
  const requestedDevice = devices.find(device => device === requested);
  selectDevice(requestedDevice ?? "desktop", false);
  for (const device of devices) {
    inspectors[device].reset(isPair ? "Loading…" : "Not captured", isPair);
    setTabStatus(device, isPair ? "Loading" : "Not captured");
  }
  try {
    const value = await api<AuditPair | Audit>(`/api/${isPair ? "audit-pairs" : "audits"}/${encodeURIComponent(id)}`);
    if (version !== selectionVersion) return;
    let config: AuditConfig;
    if (isPair) { showPair(value as AuditPair); config = (value as AuditPair).audits.desktop.config; selectDevice(activeDevice); }
    else {
      pair = undefined;
      legacy = value as Audit;
      updateAudit(legacy);
      config = legacy.config;
      selectDevice(requestedDevice ?? config.device);
    }
    displayCanonicalUrl(config);
    fillConfig(config);
    if (busy) watch(version);
  } catch (error) {
    if (version !== selectionVersion) return;
    setBusy(false);
    const message = error instanceof Error ? error.message : "Could not load this report.";
    showError(message);
    for (const device of devices) {
      inspectors[device].reset(isPair ? message : "Not captured");
      setTabStatus(device, isPair ? "Failed" : "Not captured");
    }
  }
}

$("audit-form").addEventListener("submit", event => {
  event.preventDefault();
  if (busy) return;
  $("form-error").hidden = true;
  if (field("analyzer").value === "jev" && !jevConfigured) { showError("Add JEV_API_KEY to .env or select Local heuristic in Settings."); return; }
  setBusy(true);
  stopWatching();
  pair = undefined;
  legacy = undefined;
  const version = ++selectionVersion;
  $("reports").hidden = false;
  selectDevice("desktop", false);
  for (const device of devices) {
    inspectors[device].reset("Starting…", true);
    setTabStatus(device, "Starting");
  }
  $("advanced").hidden = true;
  $("advanced-toggle").setAttribute("aria-expanded", "false");
  void (async () => {
    try {
      const input = readConfig(), displayed = field("url").value.trim(), inputVersion = urlInputVersion;
      const value = await api<AuditPair>("/api/audit-pairs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
      if (version !== selectionVersion) return;
      if (inputVersion === urlInputVersion && field("url").value.trim() === displayed) displayCanonicalUrl(value.audits.desktop.config, input.url);
      history.replaceState(null, "", `?pair=${encodeURIComponent(value.id)}&device=${activeDevice}`);
      showPair(value);
      if (busy) watch(version);
    } catch (error) {
      if (version !== selectionVersion) return;
      setBusy(false);
      $("reports").hidden = true;
      history.replaceState(null, "", location.pathname);
      const message = error instanceof Error ? error.message : "Could not start analysis.";
      showError(message);
      for (const device of devices) {
        inspectors[device].reset("Not captured");
        setTabStatus(device, "Not captured");
      }
    }
  })();
});

$("advanced-toggle").addEventListener("click", () => {
  const expanded = $("advanced").hidden;
  $("advanced").hidden = !expanded;
  $("advanced-toggle").setAttribute("aria-expanded", String(expanded));
});
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-example]")) button.addEventListener("click", () => { canonicalUrlInput = undefined; urlInputVersion++; field("url").value = button.dataset.example!; field("url").focus(); });
field("ready-type").addEventListener("change", updateReadyField);
field("analyzer").addEventListener("change", updateMethodNote);
window.addEventListener("beforeunload", () => { stopWatching(); for (const inspector of Object.values(inspectors)) inspector.destroy(); });

async function initialize(): Promise<void> {
  setBusy(true);
  try {
    const config = await api<{ jevConfigured: boolean; defaults: AuditConfig }>("/api/config");
    jevConfigured = config.jevConfigured;
    fillConfig(config.defaults);
    const jevOption = [...$<HTMLSelectElement>("analyzer").options].find(option => option.value === "jev");
    if (jevOption && !jevConfigured) jevOption.textContent = "Jev · API key needed";
    setBusy(false);
    const query = new URLSearchParams(location.search);
    if (query.has("pair")) await openReport(query.get("pair")!, true);
    else if (query.has("audit")) await openReport(query.get("audit")!, false);
  } catch (error) {
    setBusy(false);
    showError(error instanceof Error ? error.message : "Could not connect to the local server.");
  }
}
void initialize();
