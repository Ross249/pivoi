import type { AuditError, AuditReport } from "@pivoi/contracts";
import { escapeHtml } from "./escape.ts";
import { studioPanels, studioSymbols } from "./studio-panels.ts";

const glyphs = {
  desktop: '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="3.5" width="19" height="13" rx="2" fill="currentColor" fill-opacity="0.09"></rect><path d="M12 16.5V20.5M8 20.5H16"></path></g>',
  mobile: '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2.5" width="12" height="19" rx="2.5" fill="currentColor" fill-opacity="0.09"></rect><path d="M10.5 18.5H13.5"></path></g>',
  light: '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4.2" fill="currentColor" fill-opacity="0.12"></circle><path d="M12 2.5V5M12 19V21.5M2.5 12H5M19 12H21.5M5.3 5.3L7.1 7.1M16.9 16.9L18.7 18.7M18.7 5.3L16.9 7.1M7.1 16.9L5.3 18.7"></path></g>',
  dark: '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.2 14.5A8.2 8.2 0 1 1 9.5 3.8A6.5 6.5 0 0 0 20.2 14.5Z" fill="currentColor" fill-opacity="0.12"></path></g>',
  play: '<g fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M7.5 4.5L19.5 12L7.5 19.5Z"></path></g>',
  pause: '<g fill="currentColor" stroke="none"><rect x="6" y="4.5" width="4" height="15" rx="1.2"></rect><rect x="14" y="4.5" width="4" height="15" rx="1.2"></rect></g>',
  previous: '<g fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 5V19"></path><path d="M18.5 5.4L9.2 12L18.5 18.6V5.4Z" fill="currentColor" stroke-width="1.4"></path></g>',
  next: '<g fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M18.5 5V19"></path><path d="M5.5 5.4L14.8 12L5.5 18.6V5.4Z" fill="currentColor" stroke-width="1.4"></path></g>',
  heat: '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.2C14.8 6 18.5 8.8 18.5 13.5A6.5 6.5 0 1 1 5.5 13.5C5.5 10.7 7.1 8.4 8.5 6.8C8.6 8.8 9.8 9.8 10.6 9.8C10.1 7.2 10.8 4.4 12 2.2Z"></path><path d="M12 12.2C13.5 13.9 14.7 15.2 14.7 16.9A2.7 2.7 0 1 1 9.3 16.9C9.3 15.2 10.5 13.9 12 12.2Z" fill="currentColor" fill-opacity="0.18" stroke="none"></path></g>',
  dom: '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8V5.5A2.5 2.5 0 0 1 5.5 3H8M16 3H18.5A2.5 2.5 0 0 1 21 5.5V8M21 16V18.5A2.5 2.5 0 0 1 18.5 21H16M8 21H5.5A2.5 2.5 0 0 1 3 18.5V16"></path><rect x="8.5" y="8.5" width="7" height="7" rx="1.2" fill="currentColor" fill-opacity="0.14"></rect></g>',
  gaze: '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5.9 16.5C6.8 13.4 7.7 10.8 9.2 8.4" stroke-dasharray="2.4 2.2"></path><path d="M12 7.4C14.2 8.6 15.7 10.3 16.8 12.2"></path><circle cx="5" cy="18.5" r="1.8" fill="currentColor" fill-opacity="0.16"></circle><circle cx="10.2" cy="6.5" r="1.8" fill="currentColor" fill-opacity="0.16"></circle><path d="M18 12Q18.9 14.9 21.8 15.8Q18.9 16.7 18 19.6Q17.1 16.7 14.2 15.8Q17.1 14.9 18 12Z" fill="currentColor" fill-opacity="0.22"></path></g>',
  info: '<g fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 5.5v8.2"></path><circle cx="12" cy="18" r="1.2" fill="currentColor" stroke="none"></circle></g>',
};

function icon(name: keyof typeof glyphs, extraClass = ""): string {
  return `<svg class="ic ${extraClass}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${glyphs[name]}</svg>`;
}

function switchButton(group: "device" | "theme", value: "desktop" | "mobile" | "light" | "dark", selected: boolean): string {
  const label = value.charAt(0).toUpperCase() + value.slice(1);
  return `<button type="button" data-${group}="${value}" aria-pressed="${selected}" aria-label="${label}" data-hover-tip="${label}">${icon(value)}</button>`;
}

function layerButton(layer: "heat" | "dom" | "gaze", label: string, tip: string, color: string, enabled: boolean): string {
  return `<button type="button" class="layer-btn" id="${layer}-switch" aria-pressed="${enabled}" aria-label="${label}" data-hover-tip="${tip}"><span class="layer-dot" style="background:var(--viz-${color})"></span>${icon(layer)}</button>`;
}

export function siteLink(url: string, favicon?: string): string {
  const safe = /^https?:\/\//iu.test(url);
  const short = url.replace(/^https?:\/\//iu, "").replace(/\/$/u, "");
  const initial = escapeHtml(short.replace(/^www\./iu, "").charAt(0).toUpperCase());
  const urlText = escapeHtml(short);
  const link = safe
    ? `<a class="url-link" id="audited-url" href="${escapeHtml(url)}" title="${escapeHtml(url)}" rel="noopener noreferrer" target="_blank">${urlText}</a>`
    : `<span class="url-link" id="audited-url">${urlText}</span>`;
  const image = favicon ? `<img src="${escapeHtml(favicon)}" alt="">` : "";
  return `<div id="studio-site" class="topbar-left"><span class="site-favicon${image ? " has-icon" : ""}" aria-hidden="true"><span${image ? " hidden" : ""}>${initial}</span>${image}</span>${link}</div>`;
}

export type CaptureNotice = string | { device: "desktop" | "mobile"; error: AuditError };

function failureBanner(notice: CaptureNotice): string {
  const contents = typeof notice === "string" ? escapeHtml(notice) :
    `${icon(notice.device)}<code class="failure-code">${escapeHtml(notice.error.code)}</code><span>${escapeHtml(notice.error.message)}</span>`;
  return `<div class="failure-banner" role="alert"${typeof notice === "string" ? "" : ` aria-label="${notice.device} capture failed"`}>${contents}</div>`;
}

export function studioLayout(report: AuditReport, secondary?: AuditReport, notice?: CaptureNotice): string {
  const device = report.device ?? "desktop";
  const { kpis, inspector } = studioPanels(report);
  const deviceSwitch = secondary
    ? `<div class="pill-switcher" role="group" aria-label="Device viewport">${switchButton("device", "desktop", device === "desktop")}${switchButton("device", "mobile", device === "mobile")}</div>`
    : "";
  return `${studioSymbols}
<header class="topbar">
  <h1 class="sr-only">Pivoi visual attention audit</h1>
  ${siteLink(report.url, report.favicon)}
  <div class="topbar-right">${deviceSwitch}
    <div class="pill-switcher" role="group" aria-label="Color theme">${switchButton("theme", "light", true)}${switchButton("theme", "dark", false)}</div>
  </div>
</header>
${notice ? failureBanner(notice) : ""}
<main class="studio-grid">
  <div class="primary-col">
    <section class="stage-card" id="stage-card" data-device="${device}" style="--screen-ratio:${report.viewport.width / report.viewport.height}" aria-label="Captured viewport">
      <div class="device-shell">
        <div class="device-bezel"><div id="stage">
          <img id="shot" alt="Captured viewport"><canvas id="heat" aria-hidden="true"></canvas><svg id="overlay" aria-hidden="true"></svg>
          <button type="button" id="stage-hit" aria-label="Toggle playback"></button>
        </div><span class="home-indicator" aria-hidden="true"></span></div>
        <svg class="device-base" viewBox="0 0 342 16" preserveAspectRatio="none" aria-hidden="true">
          <path d="M18.8 1Q20 .35 22 .35h298q2 0 3.2.65l18 10.65v2.96q-1.8.8-4.8.8H5.6q-3 0-4.8-.8v-2.96Z" fill="var(--case-metal)" stroke="var(--case-edge)" stroke-width=".95"/>
          <path d="m1.2 11.7 339.6 0v2.56q-1.5.6-4.55.6H5.75q-3.05 0-4.55-.6Z" fill="var(--case-side)" stroke="var(--case-edge)" stroke-width=".65"/>
          <path d="M62 2.1h218l5.3 4.6H56.7Z" fill="var(--key-well)" stroke="var(--key-line)" stroke-width=".54"/>
          <path d="M123.5 7.6q0-.6 2.5-.6h90q2.5 0 2.6.6l2 2.7h-99.1Z" fill="none" stroke="var(--key-line)" stroke-width=".49"/>
        </svg>
        <span class="phone-keys" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
      </div>
    </section>
    <section class="deck-card" aria-label="Capture playback controls">
      <div class="scrub-preview" id="scrub-preview" hidden aria-hidden="true">
        <div class="scrub-image"><img class="scrub-preview-canvas" alt=""><span class="scrub-focus-mark" hidden></span></div>
        <div class="scrub-preview-foot"><output class="scrub-preview-pill"><span class="scrub-preview-time"><span id="scrub-event" hidden></span><span id="scrub-time"></span></span><span class="scrub-preview-sep" aria-hidden="true">·</span><span class="scrub-preview-bits" id="scrub-bits"></span></output></div>
      </div>
      <div class="scrub-surface" id="scrub-surface">
        <div class="waveform-box">
          <span class="wf-tag">H(t)<button type="button" class="abbr-tip" aria-expanded="false" aria-label="Explain attention entropy" data-tip-title="Attention Entropy (bits)" data-tip-desc="Shannon entropy of the normalized saliency grid. Lower values indicate tighter visual focus.">${icon("info")}</button></span>
          <span class="wf-bits" id="entropy-value"></span>
          <svg class="waveform-svg" id="plot" viewBox="0 0 600 80" preserveAspectRatio="none" role="img" aria-label="Attention entropy during capture"></svg>
        </div>
        <div class="hover-guide" id="hover-guide" hidden></div>
        <div class="seek-track">
          <div class="seek-markers" id="seek-markers" aria-hidden="true"></div>
          <input type="range" id="timeline" aria-label="Keyframe timeline" min="0" max="0" step="1" value="0">
        </div>
      </div>
      <div class="player-controls">
        <div class="pc-left">
          <button type="button" class="pc-btn pc-btn--play" id="play" data-playing="false" data-hover-tip="Play / Pause (Space)">${icon("play", "ic-play ic--lg")}${icon("pause", "ic-pause ic--lg")}<span class="sr-only">Play</span></button>
          <button type="button" class="pc-btn" id="previous" aria-label="Previous frame" data-hover-tip="Previous frame (←)">${icon("previous")}</button>
          <button type="button" class="pc-btn" id="next" aria-label="Next frame" data-hover-tip="Next frame (→)">${icon("next")}</button>
          <div class="time-pill"><span><span id="time">0 ms</span><span class="time-pill-total"> / <span id="duration">0 ms</span></span></span><span class="time-pill-frame" id="frame-number"></span></div>
        </div>
        <div class="pc-layers" role="group" aria-label="Visual overlay layers">
          ${layerButton("heat", "Heatmap overlay", "Heatmap (H)", "red", true)}
          ${layerButton("dom", "DOM candidate boxes", "DOM boxes (D)", "dom", false)}
          ${layerButton("gaze", "Gaze scanpath overlay", "Gaze path (G)", "gaze", true)}
        </div>
      </div>
    </section>
    ${kpis}
  </div>
  ${inspector}
</main>`;
}
