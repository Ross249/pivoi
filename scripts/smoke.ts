import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import type { Audit } from "../src/types";

// Explicit live acceptance check: starts two paid Jev audits through the real UI.
const base = process.env.VAI_BASE_URL ?? "http://127.0.0.1:3000";
if (!["127.0.0.1", "localhost"].includes(new URL(base).hostname)) throw new Error("Smoke tests require a local app server.");
const directory = join(homedir(), "Downloads/lighthouse-vai-v2/acceptance");
await mkdir(directory, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
const pageErrors: string[] = [];
page.on("pageerror", error => pageErrors.push(error.message));
const results: unknown[] = [];
try {
  await page.goto(base);
  await page.waitForFunction(() => !(document.querySelector("#analyze") as HTMLButtonElement).disabled);
  if (await page.title() !== "lighthouse" || await page.locator("#recent-section").count()) throw new Error("Brand or fresh-report home regressed");
  await page.screenshot({ path: join(directory, "home-desktop.png"), fullPage: true });
  for (const [url, device, name] of [["https://typesafe.ai", "desktop", "typesafe"], ["https://paper.design/", "mobile", "paper"]] as const) {
    await page.locator("#url").fill(url);
    if (!await page.locator("#advanced").isVisible()) await page.locator("#advanced-toggle").click();
    await page.locator(`[data-capture-device="${device}"]`).click();
    await page.locator("#analyzer").selectOption("jev");
    await page.locator("#duration").selectOption("5000");
    await page.locator("#advanced-toggle").click();
    const previousId = new URL(page.url()).searchParams.get("audit");
    await page.locator("#analyze").click();
    await page.waitForFunction(id => new URL(location.href).searchParams.has("audit") && new URL(location.href).searchParams.get("audit") !== id, previousId);
    // Wait for the submit response to change the URL before reading the audit ID.
    await page.locator("#progress-panel").waitFor({ state: "visible" });
    const id = new URL(page.url()).searchParams.get("audit")!;
    let audit: Audit | undefined;
    let lastProgress = "";
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      audit = await (await fetch(`${base}/api/audits/${id}`)).json() as Audit;
      if (audit.progress !== lastProgress) { console.log(`${name}: ${audit.status} · ${audit.progress}`); lastProgress = audit.progress; }
      if (["complete", "failed"].includes(audit.status)) break;
      await Bun.sleep(1000);
    }
    if (audit?.status !== "complete" || !audit.capture || !audit.report) throw new Error(`${name}: ${audit?.error ?? "did not complete"}`);
    if (audit.capture.pageAccess !== "ok" || (audit.capture.httpStatus ?? 0) >= 400) throw new Error(`${name}: captured ${audit.capture.pageAccess ?? "unknown access"}, not the homepage`);
    if (!audit.report.model.startsWith("jev-") || audit.capture.frames.length < 2 || !audit.capture.frames.some(frame => frame.labels.some(label => label.source === "jev"))) throw new Error(`${name}: missing real Jev results`);
    if (audit.config.device !== device || audit.capture.deviceProfile?.isMobile !== (device === "mobile")) throw new Error(`${name}: wrong actual browser device`);
    if (!audit.capture.frames.every(frame => frame.changes !== undefined && frame.diffResolution)) throw new Error(`${name}: missing per-frame visual changes`);
    if (name === "typesafe" && !audit.capture.frames.at(-1)!.regions.some(region => region.tag === "h1" && region.kind === "text")) throw new Error("Typesafe visible heading was excluded from capture");
    if (audit.capture.frames.some(frame => frame.labels.some(label => label.bbox.width * label.bbox.height > frame.width * frame.height * 0.15))) throw new Error(`${name}: oversized focus region`);
    await page.locator("#report").waitFor({ state: "visible" });
    await page.locator(".film-frame").last().click();
    await page.waitForFunction(filename => {
      const image = document.querySelector("#frame-image") as HTMLImageElement;
      return image.complete && image.naturalWidth > 0 && image.src.endsWith(`/${filename}`);
    }, audit.capture.frames.at(-1)!.screenshot);
    if (!await page.locator("#frame-labels .label-item").count()) throw new Error(`${name}: missing rendered labels`);
    if (!/^\d{2}:\d{2}:\d{2}$/.test((await page.locator("#report-domain").textContent()) ?? "")) throw new Error("Report heading is not a time");
    if ((await page.locator("#report-meta").textContent()) !== `${audit.capture.viewport.width} × ${audit.capture.viewport.height}`) throw new Error("Report subtitle is not dimensions only");
    await page.locator("#show-labels").uncheck();
    if (await page.locator("#overlay button").count()) throw new Error("Overlay toggle failed");
    await page.locator("#show-labels").check();
    const changedFrame = audit.capture.frames.findIndex(frame => frame.changes!.length > 0);
    if (changedFrame >= 0) {
      await page.locator(".film-frame").nth(changedFrame).click();
      await page.locator('[data-overlay-mode="changes"]').click();
      if (await page.locator(".change-box").count() !== audit.capture.frames[changedFrame].changes!.length) throw new Error("Local change overlay did not match measured regions");
      await page.screenshot({ path: join(directory, `${name}-changes.png`), fullPage: true });
      await page.locator('[data-overlay-mode="focus"]').click();
      await page.locator(".film-frame").last().click();
      await page.waitForFunction(filename => {
        const image = document.querySelector("#frame-image") as HTMLImageElement;
        return image.complete && image.naturalWidth > 0 && image.src.endsWith(`/${filename}`);
      }, audit.capture.frames.at(-1)!.screenshot);
    }
    await page.locator("#annotate").click();
    const stage = await page.locator("#frame-stage").boundingBox();
    if (!stage) throw new Error("Missing frame stage");
    await page.mouse.move(stage.x + stage.width * 0.15, stage.y + stage.height * 0.15);
    await page.mouse.down();
    await page.mouse.move(stage.x + stage.width * 0.4, stage.y + stage.height * 0.35);
    await page.mouse.up();
    await page.locator("#human-marks .human-item").waitFor();
    const exported = await (await fetch(`${base}/api/audits/${id}/report`)).json() as Audit;
    if (exported.annotations.length !== 1) throw new Error("Annotation did not persist into export");
    await page.locator("#human-marks button").click();
    await page.locator("#human-marks .human-item").waitFor({ state: "detached" });
    await page.locator("#annotate").click();
    await page.locator("#toast").waitFor({ state: "hidden" });
    await page.screenshot({ path: join(directory, `${name}-report-desktop.png`), fullPage: true });
    await page.setViewportSize({width:390,height:844});
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error("Mobile viewport overflows");
    await page.screenshot({ path: join(directory, `${name}-report-mobile.png`), fullPage: true });
    await page.reload();
    await page.locator("#report").waitFor({ state: "visible" });
    await page.setViewportSize({width:1440,height:1050});
    results.push({ url, device, id, frames:audit.capture.frames.length, analyzed:audit.report.analyzedFrames,
      labels:audit.capture.frames.flatMap(frame => frame.labels).length, refined:audit.capture.frames.flatMap(frame => frame.labels).filter(label => label.localization === "jev-box").length,
      changes:audit.capture.frames.flatMap(frame => frame.changes ?? []).length, viewport:audit.capture.viewport, model:audit.report.model, cls:audit.report.cls });
  }
  if (pageErrors.length) throw new Error(`Browser exceptions: ${pageErrors.join("; ")}`);
  await page.goto(base);
  await page.waitForFunction(() => !(document.querySelector("#analyze") as HTMLButtonElement).disabled);
  if (await page.locator("#report").isVisible() || await page.locator("#recent-section").count()) throw new Error("Home reused a previous report");
  await Bun.write(join(directory, "results.json"), JSON.stringify({ results, checks: ["fresh UI submission and SSE", "real Jev labels", "actual desktop/mobile profiles", "localized focus and per-frame changes", "time/dimensions header", "no recent or automatic reuse", "overlay toggle", "human annotation create/delete", "JSON export", "390px layout", "explicit report reload", "no browser exceptions"] }, null, 2));
  console.log(JSON.stringify(results, null, 2));
} finally { await browser.close(); }
