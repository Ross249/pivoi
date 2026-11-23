import type { AuditReport } from "@pivoi/contracts";
import { heatPixels } from "./heat.ts";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character] ?? character);
}

const styles = `
:root{color-scheme:light;--ink:#17232d;--muted:#52646d;--line:#dbe3e3;--accent:#06796a;--paper:#f4f7f6;--player:#16232a;--white:#fff;font:15px/1.48 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink)}button,input{font:inherit}button{cursor:pointer}h1,h2,p{margin:0}button:focus-visible,input:focus-visible{outline:3px solid #04a498;outline-offset:3px}
.wrap{max-width:1380px;margin:auto;padding:30px clamp(16px,4vw,54px) 60px}.top{border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 0 18px;margin:0 0 22px}
.devices{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:18px}.devices button{padding:7px 12px;background:white;color:var(--ink);border:1px solid var(--line);border-radius:8px}.devices button[aria-pressed=true]{background:var(--accent);color:white}
.brand{display:inline-flex;align-items:center;gap:11px;font-size:26px;font-weight:790;letter-spacing:-.085em}.brand::before{content:"";display:block;width:17px;height:17px;background:var(--accent);border-radius:55% 55% 58% 18%;transform:rotate(-35deg)}
.method{color:var(--muted);font-size:13px;text-align:right}h1{font-size:clamp(29px,4vw,51px);line-height:1.08;letter-spacing:-.055em}h2{font-size:18px;letter-spacing:-.026em}.target{color:var(--muted);margin-top:8px;overflow-wrap:anywhere}
.stats{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));padding:0;background:var(--white);border:1px solid var(--line);border-radius:12px;margin:25px 0 23px;overflow:hidden}.stat{padding:14px 12px 15px;border-right:1px solid var(--line);min-width:0}.stat:last-child{border:0}
dt{color:var(--muted);font-size:12px}dd{font-variant-numeric:tabular-nums;margin:3px 0 0;font-size:clamp(17px,2.4vw,26px);font-weight:720;letter-spacing:-.035em;overflow-wrap:anywhere}
.layout{display:grid;grid-template-columns:minmax(0,1fr) minmax(260px,335px);gap:22px;align-items:start}.player,.panel{min-width:0;border:1px solid var(--line);border-radius:13px;overflow:hidden;background:var(--white)}.panel{padding:16px}.side{display:grid;gap:14px;min-width:0}
.controls{display:flex;align-items:center;gap:12px;padding:13px 14px;flex-wrap:wrap}.controls label{font-size:13px;color:#354750;display:flex;align-items:center;gap:5px}.controls input{accent-color:var(--accent)}.player button{background:#ebf6f2;color:#045347;border:1px solid #bcded5;border-radius:6px;padding:5px 10px;min-width:65px}
.frame-status{margin-left:auto;color:var(--muted);font-variant-numeric:tabular-nums;font-size:13px}#stage{position:relative;width:100%;background:var(--player);overflow:hidden}#stage>*{position:absolute;inset:0;width:100%;height:100%}
#shot{display:block;object-fit:fill}#overlay,#heat{pointer-events:none}#plot{width:100%;height:80px;display:block;overflow:visible;margin-top:8px}
.scrub{padding:13px 14px 16px}.timeline-row{display:flex;gap:8px;align-items:center}.timeline-row label,.chart-caption{color:var(--muted);font-size:12px}.timeline-row input{width:100%;min-width:0;accent-color:var(--accent)}.chart-caption{display:flex;justify-content:space-between;margin-top:12px}
.field{color:var(--muted);font-size:13px;margin-top:6px;overflow-wrap:anywhere}.current{margin-top:8px;font-size:19px;font-weight:710;overflow-wrap:anywhere}.event-list{list-style:none;padding:0;margin:8px 0 0;display:grid;gap:7px}.event-list button{background:#f4f8f7;border:1px solid #dce8e5;border-radius:8px;color:var(--ink);text-align:left;width:100%;padding:8px 9px;display:grid;gap:2px;overflow-wrap:anywhere}.event-list span{font-size:12px;color:var(--muted)}.notes{margin:8px 0 0;padding-left:17px;color:var(--muted);font-size:13px;overflow-wrap:anywhere}.notes li+li{margin-top:7px}.notes code{font-size:12px;color:var(--ink)}
[hidden]{display:none!important}@media(max-width:900px){.layout{grid-template-columns:1fr}.side{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:530px){.wrap{padding-top:19px}.stats{grid-template-columns:repeat(2,minmax(0,1fr));margin:18px 0}.stat{border-bottom:1px solid var(--line)}.stat:nth-child(even){border-right:0}.stat:nth-last-child(-n+2){border-bottom:0}.side{grid-template-columns:1fr}.frame-status{margin:0}.controls{gap:7px 10px}.controls label{font-size:12px}.brand{font-size:23px}}
`;

const player = `
function mount(audit) {
  const svg = "http://www.w3.org/2000/svg";
  const overlay = byId("overlay");
  const canvas = byId("heat");
  const ctx = canvas.getContext("2d");
  const slider = byId("timeline");
  const shot = byId("shot");
  const view = audit.viewport;
  const frames = audit.frames;
  const plot = byId("plot");
  let index = Math.max(0,frames.findIndex(frame => frame.focus));
  let timer;
  function element(name, attributes) {
    const node = document.createElementNS(svg,name);
    for (const [key,value] of Object.entries(attributes)) node.setAttribute(key,value);
    return node;
  }
  function pointOK(point) {
    return point && Number.isFinite(point.x) && Number.isFinite(point.y) &&
      point.x >= 0 && point.y >= 0 && point.x <= view.width && point.y <= view.height;
  }
  function drawHeat(map) {
    canvas.width = map.columns;canvas.height = map.rows;
    const pixels = (${heatPixels.toString()})(map);
    ctx.putImageData(new ImageData(pixels,map.columns,map.rows),0,0);
  }
  function chart() {
    const values = frames.map(frame => frame.entropy);
    const left = 7, top = 5, width = 586, height = 68;
    const range = Math.max(1, ...values);
    const duration = Math.max(1,frames.at(-1).timestampMs);
    const coords = frames.map(frame => [left+frame.timestampMs/duration*width,top+height-frame.entropy/range*height]);
    const active = coords[index];
    const line = coords.map(pair=>pair.join(",")).join(" ");
    plot.replaceChildren(
      element("path",{d:"M 7 73 H 593",stroke:"#d0dddc",fill:"none"}),
      element("polyline",{points:line,stroke:"#087e72","stroke-width":2.5,fill:"none","vector-effect":"non-scaling-stroke"}),
      element("path",{d:"M "+active[0]+" 4 V 73",stroke:"#b07412","stroke-width":1.5,fill:"none","vector-effect":"non-scaling-stroke"}),
      element("rect",{x:active[0]-3,y:active[1]-3,width:6,height:6,fill:"#b07412"})
    );
  }
  function display(value) {
    index = Math.max(0,Math.min(frames.length-1,value));
    const frame = frames[index];
    slider.value = index;
    byId("time").textContent = Math.round(frame.timestampMs)+" ms";
    byId("focus").textContent = frame.focus?.label ?? "No focus observed";
    byId("selector").textContent = frame.focus?.selector ?? (frame.staleDom ? "DOM evidence unavailable" : "");
    byId("observation").textContent = (frame.phase ? frame.phase + " · " : "") + frame.source + " · H(t) " + frame.entropy.toFixed(2) + " bits";
    shot.src = "data:image/png;base64," + frame.screenshot;
    canvas.hidden = !byId("heat-switch").checked;
    if (!canvas.hidden) drawHeat(frame.map);
    overlay.replaceChildren();
    if (byId("dom-switch").checked) {
      for (const candidate of frame.candidates) {
        const r = candidate.rect;
        overlay.append(element("rect",{x:r.x,y:r.y,width:r.width,height:r.height,fill:"none",stroke:"#4feaf1",
          "stroke-width":2,"vector-effect":"non-scaling-stroke"}));
      }
    }
    if (byId("gaze-switch").checked) {
      const trail = frames.slice(0,index+1).map(entry=>entry.focus?.point).filter(pointOK);
      const active = pointOK(frame.focus?.point);
      if (trail.length > 1) overlay.append(element("polyline",{points:trail.map(p=>p.x+","+p.y).join(" "),
        fill:"none",stroke:"#ffb938","stroke-width":2.5,"vector-effect":"non-scaling-stroke"}));
      trail.forEach((point,i)=>{
        const current = active && i===trail.length-1;
        overlay.append(element("circle",{cx:point.x,cy:point.y,r:current?13:6,
          fill:"#ffca54",stroke:"#231c11","stroke-width":1.5,"fill-opacity":current?1:0.7,"vector-effect":"non-scaling-stroke"}));
      });
    }
    chart();
  }
  function togglePlayback() {
    const control = byId("play");
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
      control.textContent = "Play";
      return;
    }
    if (index >= frames.length-1) display(0);
    control.textContent = "Pause";
    function next() {
      if (index >= frames.length-1) {
        timer = undefined;control.textContent = "Play";return;
      }
      const between = frames[index+1].timestampMs - frames[index].timestampMs;
      timer = setTimeout(() => { display(index+1);next(); },Math.max(40,Math.min(2000,between)));
    }
    next();
  }
  byId("stage").style.aspectRatio = view.width+"/"+view.height;
  if (audit.device==="mobile" && view.height>view.width) {
    byId("stage").style.maxWidth = (75*view.width/view.height)+"vh";
    byId("stage").style.margin = "auto";
  }
  overlay.setAttribute("viewBox","0 0 "+view.width+" "+view.height);
  slider.max = frames.length-1;
  slider.addEventListener("input",()=>display(Number(slider.value)));
  byId("play").addEventListener("click",togglePlayback);
  for (const id of ["heat-switch","dom-switch","gaze-switch"]) byId(id).addEventListener("change",()=>display(index));
  for (const button of document.querySelectorAll("[data-frame]")) {
    button.addEventListener("click",() => {
      if (timer) togglePlayback();
      const next = frames.findIndex(frame=>frame.frameId===Number(button.dataset.frame));
      if (next >= 0) display(next);
    });
  }
  display(index);
  return () => clearTimeout(timer);
}`;

const script = `
(() => {
  const byId = id => document.getElementById(id);
  ${player}
  const devices = document.querySelectorAll("button[data-device]");
  const reports = new Map();
  let stop;
  function select(device) {
    stop?.();
    if (devices.length) {
      byId("view").replaceChildren(byId(device+"-view").content.cloneNode(true));
      for (const button of devices) button.setAttribute("aria-pressed",String(button.dataset.device===device));
    }
    if (!reports.has(device)) reports.set(device,JSON.parse(byId(device==="mobile" ? "mobile-data" : "data").textContent));
    stop = mount(reports.get(device));
  }
  for (const button of devices) button.addEventListener("click",()=>select(button.dataset.device));
  select("desktop");
})();
`;

function view(report: AuditReport): string {
  const { metrics } = report;
  const scalar = [
    ["First focus", metrics.TTFA === null ? "—" : `${Math.round(metrics.TTFA)} ms`],
    ["pCLS", metrics.pCLS.toFixed(3)], ["Hijacks", String(metrics.hijackCount)],
    ["Churn", metrics.churn.toFixed(2)], ["AHI", metrics.AHI.toFixed(2)],
    ["Dead gaze", `${Math.round(metrics.focalDeadGazeMs)} ms`],
  ];
  const labels: Record<AuditReport["hijacks"][number]["category"], string> = {
    CLS_HIJACK: "Layout shift hijack",
    PERIPHERAL_MOTION_DISTRACTION: "Peripheral motion",
    SKELETON_TOPOLOGY_MISMATCH: "Skeleton topology mismatch",
  };
  const anomalies: Record<AuditReport["anomalies"][number]["code"], string> = {
    FONT_SWAP: "Font swap and text reflow",
    SKELETON_TOPOLOGY_MISMATCH: "Skeleton topology mismatch",
    PERIPHERAL_MOTION_DISTRACTION: "Peripheral motion",
    SECTION_COLOR_DISCONTINUITY: "Section color discontinuity",
    SECTION_SPACING_DISCONTINUITY: "Section spacing discontinuity",
  };
  const hijackKeys = new Set(report.hijacks.map(event => `${event.frameId}:${event.category}`));
  const events = [
    ...report.hijacks.map(event => ({ title: `Hijack · ${labels[event.category]}`, ...event })),
    ...report.anomalies
      .filter(event => !hijackKeys.has(`${event.frameId}:${event.code}`))
      .map(event => ({ title: anomalies[event.code], ...event })),
  ].sort((a, b) => a.timestampMs - b.timestampMs);
  const modeLabel = report.mode === "offline" ? "local (no Jev)" : `${report.mode} Jev`;
  return `<header class="top"><span class="brand">Pivoi</span><span class="method">${escapeHtml(report.saliencyModel)} saliency · ${escapeHtml(modeLabel)}</span></header>
<h1>Cold-start audit</h1><p class="target">${escapeHtml(report.url)}</p>
<dl class="stats">${scalar.map(([key, value]) => `<div class="stat"><dt>${key}</dt><dd>${value}</dd></div>`).join("")}</dl>
<div class="layout"><section class="player" aria-label="Capture playback">
<div class="controls"><button id="play" type="button">Play</button>
<label><input type="checkbox" id="heat-switch" checked>Heatmap</label>
<label><input type="checkbox" id="dom-switch">DOM boxes</label>
<label><input type="checkbox" id="gaze-switch" checked>Gaze path</label><output class="frame-status" id="time" for="timeline"></output></div>
<div id="stage"><img id="shot" alt="Captured viewport"><canvas id="heat" aria-hidden="true"></canvas><svg id="overlay" aria-hidden="true"></svg></div>
<div class="scrub"><div class="timeline-row"><label for="timeline">Frame</label><input type="range" id="timeline" min="0" max="0" value="0" step="1"></div>
<p class="chart-caption"><span>Attention entropy · bits</span><span>${Math.round(report.durationMs)} ms captured</span></p>
<svg id="plot" viewBox="0 0 600 80" preserveAspectRatio="none" role="img" aria-label="Attention entropy during capture"></svg></div></section>
<aside class="side"><section class="panel"><h2>Current focus</h2>
<p id="focus" class="current"></p><p id="selector" class="field"></p><p id="observation" class="field"></p>
${metrics.focalDeadGazeSelector ? `<p class="field">Hydration window on ${escapeHtml(metrics.focalDeadGazeSelector)}</p>` : ""}</section>
<section class="panel"><h2>Attention events</h2>
${events.length ? `<ul class="event-list">${events.map(event => `<li><button type="button" data-frame="${event.frameId}">${escapeHtml(event.title)}
<span>${Math.round(event.timestampMs)} ms${event.selector ? ` · ${escapeHtml(event.selector)}` : ""}</span></button></li>`).join("")}</ul>`
  : '<p class="field">No attention events recorded.</p>'}</section>
<section class="panel"><h2>Capture details</h2><p class="field">${report.device === "mobile" ? "Mobile · " : report.device === "desktop" ? "Desktop · " : ""}Viewport ${report.viewport.width} × ${report.viewport.height} · raw CLS ${metrics.rawCLS.toFixed(3)}.</p>
<p class="field">${report.captureEnd}${report.readyAtMs !== undefined ? ` · ready at ${Math.round(report.readyAtMs)} ms` : ""}</p>
${report.degradations.length ? `<ul class="notes">${report.degradations.map(item => `<li><code>${escapeHtml(item.code)}</code> · ${escapeHtml(item.message)}</li>`).join("")}</ul>` : ""}
</section></aside></div>`;
}

function data(report: AuditReport): string {
  return JSON.stringify(report).replace(/</gu, "\\u003c").replace(/\u2028/gu, "\\u2028").replace(/\u2029/gu, "\\u2029");
}

export function renderHtml(report: AuditReport, mobile?: AuditReport, notice?: string): string {
  const views = mobile ? `<div class="devices" role="group" aria-label="Audit device">
    <button type="button" data-device="desktop" aria-pressed="true">Desktop · ${report.viewport.width} × ${report.viewport.height}</button>
    <button type="button" data-device="mobile" aria-pressed="false">Mobile · ${mobile.viewport.width} × ${mobile.viewport.height}</button></div>
    <div id="view"></div><template id="desktop-view">${view(report)}</template><template id="mobile-view">${view(mobile)}</template>
    <script type="application/json" id="mobile-data">${data(mobile)}</script>` : view(report);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';img-src data:;style-src 'unsafe-inline';script-src 'unsafe-inline';base-uri 'none';form-action 'none'">
<title>Pivoi · Cold-start audit</title><style>${styles}</style></head><body><main class="wrap">
${notice ? `<p class="panel">${escapeHtml(notice)}</p>` : ""}${views}</main><script type="application/json" id="data">${data(report)}</script><script>${script}</script></body></html>`;
}
