import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import type { Audit } from "../src/types";

// Explicit live acceptance check: starts two paid Jev audits through the real UI.
const base = process.env.VAI_BASE_URL ?? "http://127.0.0.1:3000";
if (!["127.0.0.1", "localhost"].includes(new URL(base).hostname)) throw new Error("Smoke tests require a local app server.");
const directory = join(homedir(), "Downloads/lighthouse-vai/acceptance");
await mkdir(directory, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
const pageErrors: string[] = [];
page.on("pageerror", error => pageErrors.push(error.message));
const results: unknown[] = [];
try {
  await page.goto(base);
  await page.waitForFunction(() => !(document.querySelector("#analyze") as HTMLButtonElement).disabled);
  await page.screenshot({ path: join(directory, "home-desktop.png"), fullPage: true });
  for (const [url, device, name] of [["https://typesafe.ai", "desktop", "typesafe"], ["https://paper.design/", "mobile", "paper"]] as const) {
    await page.locator("#url").fill(url);
    if (!await page.locator("#advanced").isVisible()) await page.locator("#advanced-toggle").click();
    await page.locator("#device").selectOption(device);
    await page.locator("#analyzer").selectOption("jev");
    await page.locator("#duration").selectOption("5000");
    await page.locator("#analyze").click();
    await page.waitForFunction(() => new URL(location.href).searchParams.has("audit") && (document.querySelector("#analyze") as HTMLButtonElement).disabled);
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
    if (!audit.report.model.startsWith("jev-") || audit.capture.frames.length < 2 || !audit.capture.frames.some(frame => frame.labels.some(label => label.source === "jev"))) throw new Error(`${name}: missing real Jev results`);
    await page.locator("#report").waitFor({ state: "visible" });
    await page.locator(".film-frame").last().click();
    await page.waitForFunction(() => (document.querySelector("#frame-image") as HTMLImageElement).complete);
    if (!await page.locator("#frame-labels .label-item").count()) throw new Error(`${name}: missing rendered labels`);
    await page.locator("#show-labels").uncheck();
    if (await page.locator("#overlay button").count()) throw new Error("Overlay toggle failed");
    await page.locator("#show-labels").check();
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
    await page.screenshot({ path: join(directory, `${name}-report-desktop.png`), fullPage: true });
    await page.setViewportSize({width:390,height:844});
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error("Mobile viewport overflows");
    await page.screenshot({ path: join(directory, `${name}-report-mobile.png`), fullPage: true });
    await page.reload();
    await page.locator("#report").waitFor({ state: "visible" });
    await page.setViewportSize({width:1440,height:1050});
    results.push({ url, device, id, frames:audit.capture.frames.length, analyzed:audit.report.analyzedFrames,
      labels:audit.capture.frames.flatMap(frame => frame.labels).length, model:audit.report.model, cls:audit.report.cls });
  }
  if (pageErrors.length) throw new Error(`Browser exceptions: ${pageErrors.join("; ")}`);
  await Bun.write(join(directory, "results.json"), JSON.stringify({ results, checks: ["real UI submission and SSE", "real Jev labels", "overlay toggle", "human annotation create/delete", "JSON export", "390px layout", "report reload", "no browser exceptions"] }, null, 2));
  console.log(JSON.stringify(results, null, 2));
} finally { await browser.close(); }
