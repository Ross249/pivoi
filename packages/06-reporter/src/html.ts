import type { AuditReport, DeviceReport } from "@pivoi/contracts";
import { buildGazeSketch } from "./gaze-sketch.ts";
import { heatPixels } from "./heat.ts";
import { siteLink, studioLayout } from "./studio-layout.ts";
import { bindStudioTips, mountPanels, studioPanels } from "./studio-panels.ts";
import { mountPlayer } from "./studio-player.ts";
import styles from "./studio.css" with { type: "text" };

function mountStudio(
  player: typeof mountPlayer,
  panels: typeof mountPanels,
  tips: typeof bindStudioTips,
  heat: typeof heatPixels,
  sketch: typeof buildGazeSketch,
) {
  function requireElement<T extends Element>(element: T | null, selector: string): T {
    if (!element) throw new Error(`Missing studio element: ${selector}`);
    return element;
  }
  const byId = (id: string) => requireElement(document.getElementById(id), "#" + id);
  const devices = document.querySelectorAll<HTMLButtonElement>("button[data-device]");
  const themes = document.querySelectorAll<HTMLButtonElement>("button[data-theme]");
  const alternate = document.querySelector<HTMLTemplateElement>("#alternate-panels");
  const payload: AuditReport = JSON.parse(byId("data").textContent ?? "");
  const shell = requireElement(document.querySelector<HTMLElement>(".device-shell"), ".device-shell");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let stop: (() => void) | undefined;
  let current: string | undefined;
  let transition: Animation | undefined;
  let selected: string;

  function checkSiteIcon() {
    const badge = document.querySelector<HTMLElement>("#studio-site .has-icon");
    const img = badge?.querySelector("img");
    if (!badge || !img) return;
    const fallback = () => {
      img.remove();
      badge.classList.remove("has-icon");
      const fallbackSpan = badge.querySelector("span");
      if (fallbackSpan) fallbackSpan.hidden = false;
    };
    img.onerror = fallback;
    if (img.complete && !img.naturalWidth) fallback();
  }

  function applyTheme(theme: string) {
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle("dark", theme === "dark");
    for (const button of themes) button.setAttribute("aria-pressed", String(button.dataset.theme === theme));
  }
  for (const button of themes) {
    button.onclick = () => {
      if (button.dataset.theme) applyTheme(button.dataset.theme);
    };
  }
  applyTheme("light");
  tips();

  function read(device: string): DeviceReport {
    const entry = device === "desktop" ? payload.devices.desktop : payload.devices.mobile;
    if (!entry || entry.status !== "ok") throw new Error(`Missing ${device} report`);
    return entry.report;
  }

  function show(device: string) {
    const report = read(device);
    if (current !== undefined && current !== device && alternate) {
      for (const incoming of Array.from(alternate.content.children)) {
        const outgoing = byId(incoming.id);
        outgoing.replaceWith(incoming);
        alternate.content.append(outgoing);
      }
    }
    checkSiteIcon();
    shell.inert = false;
    stop = player(report, panels(report), heat, sketch);
    current = device;
  }

  const clear = { opacity: 1, filter: "blur(0px)", transform: "scale(1)" };
  const blurred = { opacity: 0, filter: "blur(10px)", transform: "scale(0.982)" };
  function select(device: string) {
    if (selected === device) return;
    selected = device;
    stop?.();
    stop = undefined;
    transition?.cancel();
    for (const button of devices) button.setAttribute("aria-pressed", String(button.dataset.device === device));
    if (current === undefined || current === device || reducedMotion.matches || !shell.animate) {
      show(device);
      return;
    }
    shell.inert = true;
    const outgoing = shell.animate([clear, blurred], { duration: 95, easing: "cubic-bezier(.55, .085, .68, .53)", fill: "forwards" });
    transition = outgoing;
    outgoing.onfinish = () => {
      if (selected !== device || transition !== outgoing) return;
      show(device);
      outgoing.cancel();
      transition = shell.animate([blurred, clear], { duration: 155, easing: "cubic-bezier(.215, .61, .355, 1)" });
    };
  }
  reducedMotion.addEventListener("change", () => {
    if (!reducedMotion.matches) return;
    transition?.cancel();
    transition = undefined;
    if (!stop) show(selected);
  });
  for (const button of devices) {
    button.onclick = () => {
      if (button.dataset.device) select(button.dataset.device);
    };
  }
  const initialDevice = payload.devices.desktop?.status === "ok" ? "desktop" : "mobile";
  select(initialDevice);
}

const script = `(${mountStudio})(${mountPlayer}, ${mountPanels}, ${bindStudioTips}, ${heatPixels}, ${buildGazeSketch});`;

export function renderHtml(audit: AuditReport): string {
  const desktop = audit.devices.desktop, mobile = audit.devices.mobile;
  const report = desktop?.status === "ok" ? desktop.report : mobile?.status === "ok" ? mobile.report : undefined;
  if (!report) throw new Error("HTML requires a successful device audit");
  const secondary = desktop?.status === "ok" && mobile?.status === "ok" ? mobile.report : undefined;
  const alternate = secondary && studioPanels(secondary);
  const serialized = JSON.stringify(audit).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';img-src data:;style-src 'unsafe-inline';script-src 'unsafe-inline';base-uri 'none';form-action 'none'">
<title>Pivoi · Visual Attention Audit</title><style>${styles}</style></head><body><div class="page">
${studioLayout(audit, report, secondary)}</div>
${alternate ? `<template id="alternate-panels">${secondary && (secondary.url !== report.url || secondary.favicon !== report.favicon) ? siteLink(secondary.url, secondary.favicon) : ""}${alternate.kpis}${alternate.inspector}</template>` : ""}
<script type="application/json" id="data">${serialized}</script>
<script>${script}</script></body></html>`;
}
