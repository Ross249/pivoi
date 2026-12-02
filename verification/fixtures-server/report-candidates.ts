import assert from "node:assert/strict";
import { createAuditReport, deviceReportSchema, type DeviceReport } from "@pivoi/contracts";
import type { Page } from "playwright-core";
import { renderHtml } from "../../packages/06-reporter/src/html.ts";

export async function verifyReportCandidates(page: Page, report: DeviceReport): Promise<void> {
  const sample = report.frames.flatMap(frame => frame.candidates)[0];
  assert.ok(sample && report.frames.length >= 2);
  function fixture(device: "desktop" | "mobile", width: number, height: number) {
    return deviceReportSchema.parse({ ...report, device, viewport: { width, height },
      frames: report.frames.map((frame, index) => ({
        ...frame,
        candidates: [0, 1, 2].map(rank => ({
          ...sample, frameId: frame.frameId, label: rank === 2 ? "Visual region" : "Repeated label",
          selector: rank === 2 ? null : "#choice-" + rank,
          rect: { x: width / 8 + rank * 35, y: 40 + index * 19, width: 100, height: 56 },
        })),
      })),
    });
  }
  const desktop = fixture("desktop", 960, 640);
  const mobile = fixture("mobile", 360, 740);
  const html = renderHtml(createAuditReport({ desktop: { status: "ok", report: desktop }, mobile: { status: "ok", report: mobile } }));
  await page.goto("about:blank");
  await page.setContent(html);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const drawer = page.locator("#candidate-drawer > summary");
  const rows = page.locator("#candidate-list").getByRole("button");
  const mark = page.locator("#candidate-highlight");
  const timeline = page.locator("#timeline");
  async function matches(device: DeviceReport, frameIndex: number, rank: number) {
    const target = device.frames[frameIndex]?.candidates[rank];
    assert.ok(target);
    const { box, screen } = await mark.evaluate(node => ({
      box: node.getBoundingClientRect().toJSON() as DOMRect,
      screen: document.getElementById("shot")!.getBoundingClientRect().toJSON() as DOMRect,
    }));
    const sx = screen.width / device.viewport.width, sy = screen.height / device.viewport.height;
    const near = (a: number, b: number) => Math.abs(a - b) < 1;
    assert.ok(near(box.x, screen.x + target.rect.x * sx) && near(box.y, screen.y + target.rect.y * sy) &&
      near(box.width, target.rect.width * sx) && near(box.height, target.rect.height * sy),
    `Expected highlight on ${device.device} frame ${frameIndex} candidate ${rank}`);
  }
  await timeline.press("Home");
  await drawer.click();
  await page.locator("#candidate-list .cand-row").first().waitFor();
  assert.equal(await rows.count(), 3, "Each candidate must be an interactive control");
  await rows.nth(1).hover();
  await matches(desktop, 0, 1);
  await drawer.hover();
  await mark.waitFor({ state: "detached" });
  await drawer.focus();
  await page.keyboard.press("Tab");
  await rows.first().hover();
  await page.keyboard.press("Tab");
  await matches(desktop, 0, 1);
  await rows.first().hover({ position: { x: 12, y: 12 } });
  await matches(desktop, 0, 0);
  await rows.nth(1).click();
  await rows.nth(0).hover();
  await matches(desktop, 0, 0);
  await drawer.hover();
  await matches(desktop, 0, 1);
  assert.equal(await rows.nth(1).getAttribute("aria-pressed"), "true");
  for (const theme of ["dark", "light"]) {
    await page.locator(`button[data-theme="${theme}"]`).click();
    const stroke = await mark.evaluate(node => getComputedStyle(node).stroke);
    const accent = await rows.nth(1).locator(".cand-bar-fill").evaluate(node => getComputedStyle(node).backgroundColor);
    assert.equal(stroke, accent, `The highlight must use the Studio focus color in ${theme} mode`);
  }
  for (const overlay of ["dom", "heat", "gaze"]) {
    await page.locator("#" + overlay + "-switch").click();
    await matches(desktop, 0, 1);
  }
  await page.setViewportSize({ width: 375, height: 900 });
  await matches(desktop, 0, 1);
  await rows.nth(1).click();
  assert.equal(await rows.nth(1).getAttribute("aria-pressed"), "false");
  assert.equal(await mark.count(), 0);
  await drawer.hover();
  await drawer.focus();
  await page.keyboard.press("Tab");
  await matches(desktop, 0, 0);
  await page.keyboard.press("Enter");
  assert.equal(await rows.first().getAttribute("aria-pressed"), "true");
  await page.keyboard.press("Tab");
  await matches(desktop, 0, 1);
  await page.keyboard.press("Tab");
  await matches(desktop, 0, 2);
  assert.ok(await mark.evaluate(node => getComputedStyle(node).strokeDasharray !== "none"), "Visual fallback must be distinguishable");
  await timeline.press("ArrowRight");
  assert.equal(await mark.count(), 0);
  assert.equal(await page.locator('#candidate-list [aria-pressed="true"]').count(), 0);
  await rows.nth(1).click();
  await matches(desktop, 1, 1);
  await drawer.click();
  await mark.waitFor({ state: "detached" });
  await drawer.click();
  assert.equal(await rows.nth(1).getAttribute("aria-pressed"), "false");
  await rows.nth(0).click();
  const deviceButton = (name: string) => page.getByRole("button", { name, exact: true });
  await deviceButton("Mobile").click();
  assert.equal(await mark.count(), 0);
  await drawer.click();
  await rows.nth(1).click();
  await matches(mobile, Number(await timeline.inputValue()), 1);
  await deviceButton("Desktop").click();
  assert.equal(await mark.count(), 0);
  assert.equal(await rows.nth(0).getAttribute("aria-pressed"), "false");

  const browser = page.context().browser();
  assert.ok(browser);
  const touch = await browser.newPage({ offline: true, hasTouch: true, viewport: { width: 375, height: 900 } });
  try {
    await touch.emulateMedia({ reducedMotion: "reduce" });
    await touch.setContent(html);
    await touch.locator("#candidate-drawer > summary").tap();
    const row = touch.locator("#candidate-list").getByRole("button").nth(1);
    await row.tap();
    assert.equal(await row.getAttribute("aria-pressed"), "true");
    assert.ok(await touch.locator("#candidate-highlight").isVisible());
    await row.tap();
    assert.equal(await row.getAttribute("aria-pressed"), "false");
    assert.equal(await touch.locator("#candidate-highlight").count(), 0);
  } finally {
    await touch.close();
  }
}
