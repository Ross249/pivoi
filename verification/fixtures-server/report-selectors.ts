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
      frameId: first.frameId, timestampMs: first.timestampMs, title: "Font reflow", explanation: "Text moved.",
      remediation: "Adjust fallback metrics.", victimSelector: selector, culpritSelector: selector }],
    anomalies: [{ code: "FONT_SWAP", frameId: first.frameId, timestampMs: first.timestampMs, selector, magnitude: score(5) }],
    hijacks: report.hijacks.map(event => ({ ...event, selector })),
  } } })));
  const diagnostics = page.getByRole("region", { name: "Diagnostics" });
  assert.equal(await diagnostics.locator("h3").textContent(), "Font reflow");
  assert.match(await diagnostics.innerText(), /Adjust fallback metrics/u);
  await diagnostics.getByRole("button", { name: "Copy culprit selector" }).click();
  await diagnostics.getByRole("button", { name: "Copy victim selector" }).click();
  await diagnostics.getByRole("button", { name: "Show evidence", exact: false }).click();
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
}
