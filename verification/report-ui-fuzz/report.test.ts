import assert from "node:assert/strict";
import { mkdir, readFile, rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "bun:test";
import { chromium } from "playwright-core";
import fc from "fast-check";
import { auditReportSchema } from "@pivoi/contracts";
import { runCli } from "../fixtures-server/verify.ts";
import { verifyReportCandidates } from "../fixtures-server/report-candidates.ts";
import { verifyReportControls } from "../fixtures-server/report-controls.ts";
import { verifyReportSelectors } from "../fixtures-server/report-selectors.ts";
import { verifyReportTooltips } from "../fixtures-server/report-tooltips.ts";
import { startFixtures } from "../fixtures-server/server.ts";

test("50 interactions preserve a self-contained, responsive, error-free report", async () => {
  const directory = process.env.PIVOI_VERIFY_DIR;
  const scratch = directory ? undefined : await mkdtemp(join(tmpdir(), "pivoi-report-fuzz-"));
  const root = resolve(directory ?? scratch ?? ".");
  const fixtures = directory ? undefined : await startFixtures();
  const reportDir = join(root, "02-focal-cls-hijack");
  const browser = await chromium.launch({ headless: true });
  try {
    if (fixtures) {
      const audit = await runCli(["tooling/entry.ts"], [fixtures.origin + "/fixtures/02-focal-cls-hijack",
        "--jev-mode", "off", "--saliency", "heuristic", "--artifacts", "--out", reportDir], process.env, 10_000);
      assert.equal(audit.code, 0, audit.stderr);
    }
    const parsed = auditReportSchema.parse(JSON.parse(await readFile(join(reportDir, "data", "report.json"), "utf8")));
    const entry = parsed.devices.desktop;
    assert.ok(entry?.status === "ok");
    const report = entry.report;
    const context = await browser.newContext({ offline: true, viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const errors: string[] = [];
    const external: string[] = [];
    const file = pathToFileURL(join(reportDir, "report.html")).href;
    await context.route("**/*", route => {
      const url = route.request().url();
      if (url === file && route.request().isNavigationRequest()) return route.continue();
      external.push(url);
      return route.abort();
    });
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await page.goto(file);
    const slider = page.locator("#timeline");
    const events = page.locator("[data-frame]");
    const play = page.locator("#play");

    async function invariant(): Promise<void> {
      await page.locator("#shot").evaluate(img => {
        if (!(img instanceof HTMLImageElement)) throw new Error("Expected a captured image.");
        return img.decode();
      });
      const visible = await page.evaluate(() => {
        const stage = document.querySelector<HTMLElement>("#stage");
        const shot = document.querySelector<HTMLImageElement>("#shot");
        const overlay = document.querySelector<SVGSVGElement>("#overlay");
        const timeline = document.querySelector<HTMLInputElement>("#timeline");
        const box = overlay?.viewBox.baseVal;
        if (!stage || !shot || !overlay || !timeline || !box) throw new Error("Report player missing");
        const circles = [...overlay.querySelectorAll("circle")];
        const validCoordinates = circles.every(circle => {
          const cx = Number(circle.getAttribute("cx")), cy = Number(circle.getAttribute("cy"));
          return Number.isFinite(cx) && Number.isFinite(cy) && cx >= 0 && cx <= box.width && cy >= 0 && cy <= box.height;
        });
        const chart = document.querySelector("#plot");
        const finite = [...overlay.querySelectorAll("*"), ...chart?.querySelectorAll("*") ?? []].every(node =>
          [...node.attributes].every(attribute => !/NaN|Infinity/u.test(attribute.value)));
        return {
          validCoordinates, finite, mounted: shot.naturalWidth > 0 && stage.clientWidth > 0 && stage.clientHeight > 0,
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          value: Number(timeline.value), label: document.getElementById("focus")?.textContent,
          naturalWidth: shot.naturalWidth, naturalHeight: shot.naturalHeight,
          time: document.getElementById("time")?.textContent,
        };
      });
      assert.equal(visible.mounted, true);
      assert.equal(visible.overflow, false);
      assert.equal(visible.validCoordinates && visible.finite, true);
      assert.equal(visible.naturalWidth, report.viewport.width);
      assert.equal(visible.naturalHeight, report.viewport.height);
      const frame = report.frames[visible.value];
      assert.ok(frame, "Slider must point to a captured frame.");
      assert.equal(visible.label, frame.focus?.label ?? "No focus observed");
      assert.equal(visible.time, Math.round(frame.timestampMs).toLocaleString("en-US"));
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
    }
    await invariant();
    for (const event of await events.all()) {
      await event.click();
      const index = Number(await slider.inputValue());
      assert.equal(report.frames[index]?.frameId, Number(await event.getAttribute("data-frame")));
      await invariant();
    }
    const seed = Number(process.env.PIVOI_PBT_SEED ?? 20261119);
    const action = fc.record({ kind: fc.constantFrom("scrub", "heat", "dom", "path", "event", "viewport", "play"), position: fc.nat(100) });
    await fc.assert(fc.asyncProperty(fc.array(action, { minLength: 50, maxLength: 50 }), async steps => {
      for (const step of steps) {
        switch (step.kind) {
          case "scrub": {
            const box = await slider.boundingBox();
            assert.ok(box);
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.mouse.down();
            await page.mouse.move(box.x + 2 + (box.width - 4) * step.position / 100, box.y + box.height / 2, { steps: 2 });
            await page.mouse.up();
            break;
          }
          case "heat": await page.locator("#heat-switch").click(); break;
          case "dom": await page.locator("#dom-switch").click(); break;
          case "path": await page.locator("#gaze-switch").click(); break;
          case "event":
            if (await events.count()) await events.nth(step.position % await events.count()).click();
            break;
          case "viewport": await page.setViewportSize({ width: step.position % 2 ? 375 : 1440, height: 900 }); break;
          case "play":
            await play.click();
            if (await play.textContent() === "Pause") await play.click();
            break;
        }
        await invariant();
      }
    }), { seed, numRuns: 1, endOnFailure: true });
    for (const width of [375, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await invariant();
      if (directory) {
        await mkdir(root, { recursive: true });
        await page.screenshot({ path: join(root, `report-${width}.png`), fullPage: true });
      }
    }
    await verifyReportCandidates(page, report);
    await verifyReportSelectors(page, report);
    await verifyReportControls(page);
    await verifyReportTooltips(page, report);
  } finally {
    await browser.close();
    if (fixtures) await fixtures.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}, 45_000);
