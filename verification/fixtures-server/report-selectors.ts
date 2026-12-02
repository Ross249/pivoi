import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { createAuditReport, cssSelectorSchema, score, type DeviceReport } from "@pivoi/contracts";
import { renderHtml } from "../../packages/06-reporter/src/html.ts";

export async function verifyReportSelectors(page: Page, report: DeviceReport): Promise<void> {
  const selector = cssSelectorSchema.parse("main > section:nth-of-type(3) > ." + "longComponentName".repeat(16) + "action");
  const focusedIndex = report.frames.findIndex(frame => frame.focus);
  const first = report.frames[focusedIndex];
  assert.ok(first, "Selector checks require a frame with a focus");
  await page.setContent(renderHtml(createAuditReport({ [report.device]: { status: "ok", report: {
    ...report,
    frames: report.frames.map(frame => ({ ...frame, focus: frame.focus && { ...frame.focus, selector } })),
    findings: [{ id: "font-reflow", code: "FONT_REFLOW_SHIFT", severity: "warning", impactMetric: "pCLS",
      frameId: first.frameId, timestampMs: first.timestampMs, title: "Text reflowed during a font swap", explanation: "Text moved by 12 px.",
      remediation: "Adjust fallback metrics.", victimSelector: cssSelectorSchema.parse("#headline"), culpritSelector: selector }],
    anomalies: [{ code: "FONT_SWAP", frameId: first.frameId, timestampMs: first.timestampMs, selector, magnitude: score(5) }],
    hijacks: report.hijacks.map(event => ({ ...event, selector })),
  } } })));
  const diagnostics = page.getByRole("region", { name: "Diagnostics" });
  assert.equal(await diagnostics.locator("h3").textContent(), "Font swap moved text");
  const card = diagnostics.locator(".finding");
  assert.equal((await card.innerText()).trim().toLowerCase().replace(/\s+/gu, " "), "font swap moved text warning copy fix prompt");
  assert.equal(await diagnostics.locator(".finding-selector code").first().isVisible(), false);
  assert.ok(!(await diagnostics.innerText()).includes("Text moved by 12 px."));
  const promptButton = diagnostics.getByRole("button", { name: "Copy fix prompt", exact: true });
  async function verifyCopyIconAlignment() {
    const [headingIcon, copyIcon] = await Promise.all([
      diagnostics.locator("h2 svg").boundingBox(), promptButton.locator("svg").boundingBox(),
    ]);
    assert.ok(headingIcon && copyIcon);
    assert.ok(Math.abs(headingIcon.x - copyIcon.x) < 0.5,
      `Expected the copy icon and Diagnostics icon to share a left edge, got ${copyIcon.x} and ${headingIcon.x}`);
  }
  const title = card.getByRole("button", { name: "Font swap moved text" });
  const severity = card.locator(".finding-severity");
  for (const width of [300, 125]) {
    await card.evaluate((node, size) => { node.style.width = size + "px"; }, width);
    const heading = await title.boundingBox();
    const badge = await severity.boundingBox();
    assert.ok(heading && badge);
    await verifyCopyIconAlignment();
    if (width === 300) {
      const gap = badge.x - (heading.x + heading.width);
      assert.ok(gap >= 0 && gap <= 12 && badge.y < heading.y + heading.height && badge.y + badge.height > heading.y,
        "The severity pill should sit next to a title that fits");
    } else {
      assert.ok(badge.y >= heading.y + heading.height && Math.abs(badge.x - heading.x) < 1,
        "The severity pill should wrap below the whole title when space is tight");
    }
  }
  await card.evaluate(node => node.style.removeProperty("width"));
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: (value: string) => { document.body.dataset.clipboard = value; return Promise.resolve(); },
    } });
  });
  await promptButton.click();
  assert.equal(await promptButton.innerText(), "Copied");
  await verifyCopyIconAlignment();
  const prompt = await page.locator("body").getAttribute("data-clipboard");
  assert.ok(prompt);
  for (const evidence of [report.url, report.device, `${report.viewport.width} × ${report.viewport.height}`,
    `${Math.round(first.timestampMs).toLocaleString("en-US")} ms`, `frame ${first.frameId}`, "Font swap moved text",
    "Text moved by 12 px.", selector, "#headline", "Adjust fallback metrics.", "FONT_REFLOW_SHIFT", "pCLS"]) {
    assert.ok(prompt.includes(evidence), `Fix prompt must include ${evidence}`);
  }
  assert.match(prompt, /rerun pivoi/iu);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    Object.defineProperty(document, "execCommand", { configurable: true, value: (command: string) => {
      if (command !== "copy") return false;
      document.body.dataset.offlineCopy = window.getSelection()?.toString() ?? "";
      return true;
    } });
  });
  await promptButton.click();
  assert.equal(await page.locator("body").getAttribute("data-offline-copy"), prompt, "Offline copy must include the entire fix prompt");
  assert.equal(await diagnostics.locator(".finding-selector code").first().isVisible(), false);
  await page.evaluate(() => {
    Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
  });
  await promptButton.click();
  assert.equal(await page.evaluate(() => window.getSelection()?.toString()), prompt, "The prompt must remain selected for manual copy");
  assert.ok((await diagnostics.innerText()).includes(prompt));
  await page.evaluate(() => {
    Object.defineProperty(document, "execCommand", { configurable: true, value: () => true });
  });
  await promptButton.click();
  assert.equal(await diagnostics.locator(".finding-prompt").isVisible(), false);
  await page.evaluate(() => {
    Reflect.deleteProperty(navigator, "clipboard");
    Reflect.deleteProperty(document, "execCommand");
  });
  const evidence = diagnostics.locator("summary[aria-label='Diagnostic evidence']");
  await evidence.click();
  assert.equal(await diagnostics.getByText("Text moved by 12 px.", { exact: true }).isVisible(), true);
  await diagnostics.getByRole("button", { name: "Copy culprit selector" }).click();
  await diagnostics.getByRole("button", { name: "Copy victim selector" }).click();
  await page.locator("#timeline").press("End");
  await diagnostics.getByRole("button", { name: "Font swap moved text", exact: true }).click();
  assert.equal(await page.locator("#timeline").inputValue(), String(focusedIndex));
  for (const width of [375, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const field of ["#selector", ".ev-target", ".finding-selector code"]) {
      const element = page.locator(field).first();
      assert.equal(await element.textContent(), selector);
      const layout = await element.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const row = node.closest(".selector-pill, .ev-item");
        if (!row) throw new Error("Missing selector row");
        const bounds = [node.getBoundingClientRect(), row.getBoundingClientRect()];
        const lines = Array.from(range.getClientRects());
        return {
          wrapped: new Set(lines.map(line => line.top)).size > 1,
          contained: bounds.every(box => lines.every(line => line.left >= box.left - 1 && line.right <= box.right + 1
            && line.top >= box.top - 1 && line.bottom <= box.bottom + 1)),
        };
      });
      assert.deepEqual(layout, { wrapped: true, contained: true }, `${field} must show the full selector at ${width}px`);
    }
    assert.equal(await page.locator(".ev-code").first().evaluate(node => getComputedStyle(node).fontWeight), "400");
  }
  await evidence.click();
  assert.equal(await diagnostics.getByText("Text moved by 12 px.", { exact: true }).isVisible(), false);
}
