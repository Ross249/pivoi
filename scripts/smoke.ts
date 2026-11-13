import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Locator } from "playwright";
import type { Audit, AuditPair } from "../src/types";

// Two paired submissions. Jev is paid; choose VAI_SMOKE_ANALYZER=heuristic for local acceptance.
const base = process.env.VAI_BASE_URL ?? "http://127.0.0.1:3000";
if (!["127.0.0.1", "localhost"].includes(new URL(base).hostname)) throw new Error("Smoke tests require a local app server.");
const analyzer = process.env.VAI_SMOKE_ANALYZER ?? "jev";
if (analyzer !== "jev" && analyzer !== "heuristic") throw new Error("VAI_SMOKE_ANALYZER must be jev or heuristic.");
const directory = join(homedir(), "Downloads/lighthouse-vai-v6/acceptance");
await mkdir(directory, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
const pageErrors: string[] = [];
page.on("pageerror", error => pageErrors.push(error.message));
const results: unknown[] = [];
async function compactLayout(panel: Locator): Promise<void> {
  const layout = await panel.evaluate(root => {
    const toolbar = root.querySelector(".frame-toolbar")!;
    const controls = ["frame-position", "frame-time", "play", "export"].map(role => toolbar.querySelector<HTMLElement>(`[data-role="${role}"]`));
    const centers = controls.map(node => { const box = node?.getBoundingClientRect(); return box ? box.y + box.height / 2 : Number.NaN; });
    const image = root.querySelector(".film-frame img")!.getBoundingClientRect();
    const arrowCenters = [...root.querySelectorAll(".carousel-control")].map(node => { const box = node.getBoundingClientRect(); return box.y + box.height / 2; });
    const summaries = [...root.querySelectorAll<HTMLElement>('[data-role="events-disclosure"] > summary, [data-role="timeline-disclosure"] > summary, [data-role="diagnostics-disclosure"] > summary, [data-role="tip"] > summary')];
    const rows = summaries.map(node => node.getBoundingClientRect());
    return { centers, arrowCenters, imageCenter: image.y + image.height / 2,
      bold: summaries.length === 4 && summaries.every(node => Number(getComputedStyle(node).fontWeight) >= 600),
      summaryHeights: rows.map(row => row.height), summaryGaps: rows.slice(1).map((row, index) => row.top - rows[index].bottom),
      removed: root.querySelectorAll('[data-role="report-domain"], [data-role="report-meta"], [data-role="timeline"], [data-role="previous"], [data-role="next"], .timeline-endpoints').length };
  });
  if (layout.removed) throw new Error("Removed report heading or timeline controls remain");
  if (layout.centers.some(center => !Number.isFinite(center)) || Math.max(...layout.centers) - Math.min(...layout.centers) > 2) throw new Error("Frame count, time, play and export must share one toolbar row");
  if (layout.arrowCenters.length !== 2 || layout.arrowCenters.some(center => Math.abs(center - layout.imageCenter) > 2)) throw new Error("Carousel arrows are not centered on the thumbnail image");
  if (!layout.bold || Math.max(...layout.summaryHeights) - Math.min(...layout.summaryHeights) > 2 || Math.max(...layout.summaryGaps) - Math.min(...layout.summaryGaps) > 2) throw new Error("Expandable section headings differ in weight, height or spacing");
}
try {
  await page.goto(base);
  await page.waitForFunction(() => !(document.querySelector("#analyze") as HTMLButtonElement).disabled);
  if (await page.title() !== "lighthouse" || await page.locator("#recent-section, #network, [data-capture-device]").count()) throw new Error("Brand, fresh-report home, or simplified controls regressed");
  const homePosition = await page.locator(".analyze-card").boundingBox();
  if (!homePosition || Math.abs(homePosition.y + homePosition.height / 2 - 525) > 105) throw new Error("Fresh home search is not centered");
  await page.screenshot({ path: join(directory, "home-desktop.png"), fullPage: true });
  for (const [url, name] of [["https://typesafe.ai", "typesafe"], ["https://paper.design/", "paper"]] as const) {
    await page.locator("#url").fill(url);
    if (name === "typesafe") {
      const typed = await page.locator(".analyze-card").boundingBox();
      if (!typed || Math.abs(typed.y - homePosition.y) > 2) throw new Error("Typing moved the home search before submission");
    }
    if (!await page.locator("#advanced").isVisible()) await page.locator("#advanced-toggle").click();
    await page.locator("#analyzer").selectOption(analyzer);
    await page.locator("#duration").selectOption("5000");
    await page.locator("#advanced-toggle").click();
    const previousId = new URL(page.url()).searchParams.get("pair");
    const response = page.waitForResponse(response => response.url().endsWith("/api/audit-pairs") && response.request().method() === "POST");
    await page.locator("#analyze").click();
    if ((await response).status() !== 202) throw new Error("Pair submission failed");
    const submittedPosition = await page.locator(".analyze-card").boundingBox();
    if (!submittedPosition || submittedPosition.y > 260) throw new Error("Submitted search did not move above the report");
    await page.waitForFunction(id => new URL(location.href).searchParams.has("pair") && new URL(location.href).searchParams.get("pair") !== id, previousId);
    const id = new URL(page.url()).searchParams.get("pair")!;
    let pair: AuditPair | undefined;
    let lastProgress = "";
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      pair = await (await fetch(`${base}/api/audit-pairs/${id}`)).json() as AuditPair;
      const progress = Object.entries(pair.audits).map(([device, audit]) => `${device}: ${audit.status} · ${audit.progress}`).join(" | ");
      if (progress !== lastProgress) { console.log(`${name}: ${progress}`); lastProgress = progress; }
      if (Object.values(pair.audits).every(audit => ["complete", "failed"].includes(audit.status))) break;
      await Bun.sleep(1000);
    }
    if (!pair) throw new Error("Missing paired report");
    const wells: { width: number; height: number }[] = [];
    for (const device of ["desktop", "mobile"] as const) {
      const audit = pair.audits[device];
      if (audit.status !== "complete" || !audit.capture || !audit.report) throw new Error(`${name} ${device}: ${audit.error ?? "did not complete"}`);
      if (audit.capture.pageAccess !== "ok" || (audit.capture.httpStatus ?? 0) >= 400) throw new Error(`${name} ${device}: homepage access failed`);
      if (audit.config.analyzer !== analyzer || audit.capture.frames.length < 2 || !audit.capture.frames.some(frame => frame.labels.some(label => label.source === analyzer))) throw new Error(`${name} ${device}: missing ${analyzer} results`);
      if (analyzer === "jev" && !audit.report.model.startsWith("jev-")) throw new Error("Missing real Jev model");
      if (audit.config.device !== device || audit.capture.deviceProfile?.isMobile !== (device === "mobile")) throw new Error(`${name}: wrong actual browser device`);
      if (!audit.capture.frames.every(frame => frame.changes !== undefined && frame.diffResolution)) throw new Error(`${name}: missing per-frame visual changes`);
      if (name === "typesafe" && !audit.capture.frames.at(-1)!.regions.some(region => region.tag === "h1" && region.kind === "text")) throw new Error("Typesafe visible heading was excluded from capture");
      if (audit.capture.frames.some(frame => frame.labels.some(label => label.bbox.width * label.bbox.height > frame.width * frame.height * 0.15))) throw new Error(`${name}: oversized focus region`);
      if (!audit.capture.frames.some(frame => frame.regions.some(region => region.snippet?.startsWith("<")))) throw new Error(`${name}: missing captured HTML`);
      if (!audit.capture.frames.some(frame => frame.domSources?.length)) throw new Error(`${name} ${device}: missing DOM hit evidence`);
      for (const frame of audit.capture.frames) {
        const sources = frame.domSources ?? [];
        if (sources.length > 128 || sources.reduce((sum, source) => sum + source.points.length, 0) > 256) throw new Error("DOM evidence exceeds capture bounds");
        if (sources.some(source => !source.selector || !source.tag || (source.snippet?.length ?? 0) > 1500)) throw new Error("Invalid captured DOM identity");
        if (sources.length && (!Number.isFinite(frame.domTimestampMs) || frame.domTimestampMs! < frame.timestampMs - 2)) throw new Error("DOM sample time is missing or precedes screenshot");
        const sourceIds = new Set([...sources.map(source => source.id), ...frame.regions.filter(region => region.type === "dom").map(region => region.id)]);
        for (const target of [...frame.regions, ...(frame.changes ?? [])]) {
          const match = target.domSource;
          if (match && (!sourceIds.has(match.sourceId) || !Number.isFinite(match.coverage) || match.coverage < 0 || match.coverage > 1)) throw new Error("DOM source link is outside its frame");
        }
      }
      await page.getByRole("tab", { name: device === "desktop" ? "Desktop" : "Mobile", exact: true }).click();
      const panel = page.locator(`.report-panel[data-device="${device}"]`);
      const role = (name: string) => panel.locator(`[data-role="${name}"]`);
      await role("report-content").waitFor({ state: "visible" });
      if (await page.locator(".report-panel:visible").count() !== 1) throw new Error("Report view must show one device at a time");
      const well = await role("frame-well").boundingBox();
      if (!well) throw new Error("Missing active device viewport");
      wells.push({ width: well.width, height: well.height });
      await panel.locator(".film-frame").last().click();
      await role("frame-image").evaluate(async node => { await (node as HTMLImageElement).decode(); });
      if (!await role("frame-labels").locator(".label-item").count()) throw new Error(`${name} ${device}: missing rendered labels`);
      if (await panel.getAttribute("data-frame-index") !== String(audit.capture.frames.length - 1)) throw new Error("Selected frame metadata is incorrect");
      if (await role("frame-position").textContent() !== `${audit.capture.frames.length} / ${audit.capture.frames.length}` || !await role("frame-time").textContent()) throw new Error("Frame count or timestamp is missing");
      await compactLayout(panel);
      const tabs = await page.getByRole("tab").evaluateAll(nodes => nodes.map(node => { const box = node.getBoundingClientRect(); return { width: box.width, height: box.height }; }));
      if (tabs.length !== 2 || Math.abs(tabs[0].width - tabs[1].width) > 1) throw new Error("Device tabs differ in width");
      await role("tip").locator(":scope > summary").focus();
      if (!await role("tip").evaluate(node => node.previousElementSibling?.getAttribute("data-role") === "diagnostics-disclosure" && getComputedStyle(node.querySelector(".tip-content")!).position === "static")) throw new Error("Tip must sit below Diagnostics in document flow");
      await page.keyboard.press("Enter");
      if (!await role("tip").getAttribute("open").then(value => value !== null)) throw new Error("Tip is not keyboard accessible");
      await page.keyboard.press("Enter");
      await role("show-labels").uncheck();
      if (await role("overlay").locator("button").count()) throw new Error("Overlay toggle failed");
      await role("show-labels").check();
      const changedFrame = audit.capture.frames.findIndex(frame => frame.changes!.length > 0);
      if (changedFrame >= 0) {
        await panel.locator(".film-frame").nth(changedFrame).click();
        await panel.locator('[data-overlay-mode="changes"]').click();
        if (await panel.locator(".change-box").count() !== audit.capture.frames[changedFrame].changes!.length) throw new Error("Local change overlay did not match measured regions");
        await panel.locator('[data-overlay-mode="focus"]').click();
        await panel.locator(".film-frame").last().click();
      }
      await role("diagnostics-disclosure").locator(":scope > summary").click();
      if (await role("diagnostics").locator(".diagnostic-detail").count()) throw new Error("Long diagnostic subtext remains");
      if (audit.report.diagnostics.length && !await role("diagnostics").locator("pre code").count()) throw new Error("Diagnostics have no source/region code blocks");
      if (audit.report.diagnostics.length && !await role("diagnostics").locator(".dom-source:has([data-dom-source]) > .source-selector").count()) throw new Error("Diagnostics have no named DOM selectors");
      if (await role("diagnostics").locator(".source-coordinates[open]").count()) throw new Error("Unavailable DOM coordinates should start collapsed");
      await role("diagnostics-disclosure").locator(":scope > summary").click();
      await role("annotate").click();
      await role("frame-stage").scrollIntoViewIfNeeded();
      const stage = await role("frame-stage").boundingBox();
      if (!stage) throw new Error("Missing frame stage");
      await page.mouse.move(stage.x + stage.width * 0.15, stage.y + stage.height * 0.15);
      await page.mouse.down();
      await page.mouse.move(stage.x + stage.width * 0.4, stage.y + stage.height * 0.35);
      await page.mouse.up();
      await role("human-marks").locator(".human-item").waitFor();
      const exported = await (await fetch(`${base}/api/audits/${audit.id}/report`)).json() as Audit;
      if (exported.annotations.length !== 1) throw new Error("Annotation did not persist into export");
      const sibling = pair.audits[device === "desktop" ? "mobile" : "desktop"];
      const siblingExport = await (await fetch(`${base}/api/audits/${sibling.id}/report`)).json() as Audit;
      if (siblingExport.annotations.length) throw new Error("Annotation leaked into sibling report");
      await role("human-marks").locator("button").click();
      await role("human-marks").locator(".human-item").waitFor({ state: "detached" });
      await role("annotate").click();
      await page.locator("#toast").waitFor({ state: "hidden" });
      await page.screenshot({ path: join(directory, `${name}-${device}-tab.png`), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error("Mobile viewport overflows");
      const strip = role("filmstrip");
      await panel.locator(".film-frame").first().click();
      const layout = await strip.evaluate(node => {
        const rect = node.getBoundingClientRect();
        return { hidden: getComputedStyle(node).scrollbarWidth === "none" && getComputedStyle(node, "::-webkit-scrollbar").display === "none",
          clipped: node.scrollHeight > node.clientHeight || [...node.querySelectorAll(".film-frame > span")].some(span => span.getBoundingClientRect().bottom > rect.bottom + 1),
          overflow: node.scrollWidth > node.clientWidth };
      });
      if (!layout.hidden || layout.clipped) throw new Error("Carousel scrollbar or timestamp clipping regressed");
      if (layout.overflow) {
        const stripBox = await strip.boundingBox();
        if (!stripBox) throw new Error("Missing carousel bounds");
        const before = await strip.evaluate(node => node.scrollLeft);
        await page.mouse.move(stripBox.x + stripBox.width - 20, stripBox.y + 25);
        await page.mouse.down();
        await page.mouse.move(stripBox.x + 20, stripBox.y + 25, { steps: 8 });
        await page.mouse.up();
        if (await strip.evaluate(node => node.scrollLeft) <= before || await panel.getAttribute("data-frame-index") !== "0") throw new Error("Carousel pan failed or selected a frame");
      }
      await panel.locator(".film-frame").last().click();
      if (await panel.getAttribute("data-frame-index") !== String(audit.capture.frames.length - 1)) throw new Error("Carousel click failed after pan");
      await compactLayout(panel);
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({ path: join(directory, `${name}-${device}-tab-390.png`), fullPage: true });
      await page.setViewportSize({ width: 1440, height: 1050 });
      results.push({ url, device, pairId: id, id: audit.id, frames: audit.capture.frames.length, analyzed: audit.report.analyzedFrames,
        labels: audit.capture.frames.flatMap(frame => frame.labels).length, refined: audit.capture.frames.flatMap(frame => frame.labels).filter(label => label.localization === "jev-box").length,
        snippets: audit.capture.frames.flatMap(frame => frame.regions).filter(region => region.snippet).length,
        domSources: audit.capture.frames.reduce((sum, frame) => sum + (frame.domSources?.length ?? 0), 0),
        changes: audit.capture.frames.flatMap(frame => frame.changes ?? []).length, viewport: audit.capture.viewport, model: audit.report.model });
    }
    if (wells.length !== 2 || Math.abs(wells[0].width - wells[1].width) > 1 || Math.abs(wells[0].height - wells[1].height) > 1) throw new Error("Device viewport wells differ in size");
    await page.reload();
    await page.locator('.report-panel[data-device="mobile"] [data-role="report-content"]').waitFor({ state: "visible" });
    if (await page.getByRole("tab", { name: "Mobile", exact: true }).getAttribute("aria-selected") !== "true") throw new Error("Selected device did not survive reload");
  }
  if (pageErrors.length) throw new Error(`Browser exceptions: ${pageErrors.join("; ")}`);
  await page.goto(base);
  await page.waitForFunction(() => !(document.querySelector("#analyze") as HTMLButtonElement).disabled);
  if (await page.locator("#reports").isVisible() || await page.locator("#recent-section").count()) throw new Error("Home reused a previous report");
  await Bun.write(join(directory, "results.json"), JSON.stringify({ analyzer, results, checks: ["centered home until submission", "fresh paired UI submissions", `four ${analyzer} reports`, "actual desktop/mobile profiles", "one visible device tab at a time", "equal device tabs and viewport wells", "localized focus and per-frame changes", "bounded DOM evidence and sample timestamps", "same-frame DOM source links", "named diagnostic DOM selectors", "collapsed unavailable coordinates", "keyboard Tip below Diagnostics", "removed report heading and slider", "integrated frame toolbar", "bold even disclosure rows", "image-centered carousel arrows", "carousel pan without selecting", "hidden carousel scrollbars and full timestamps", "independent human annotations", "JSON export", "390px layout", "paired permalink and selected tab reload", "no automatic reuse", "no browser exceptions"] }, null, 2));
  console.log(JSON.stringify(results, null, 2));
} finally { await browser.close(); }
