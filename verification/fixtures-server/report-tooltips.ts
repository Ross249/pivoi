import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { createAuditReport, deviceReportSchema, type DeviceReport } from "@pivoi/contracts";
import { renderHtml } from "../../packages/06-reporter/src/html.ts";

export async function verifyReportTooltips(page: Page, report: DeviceReport): Promise<void> {
  const selector = "main > section:nth-of-type(3) > ." + "longComponentName".repeat(16) + "action";
  const baseFrame = report.frames[0];
  assert.ok(baseFrame, "Expected at least one frame in report");

  const desktop = deviceReportSchema.parse({
    ...report,
    device: "desktop",
    durationMs: 5142,
    ttiMs: 5142,
    frames: [
      { ...baseFrame, frameId: 1, timestampMs: 120, entropy: 2.15 },
      { ...baseFrame, frameId: 2, timestampMs: 5142, entropy: 10.03 },
    ],
    hijacks: [{ timestampMs: 5142, frameId: 2, selector, category: "CLS_HIJACK", distance: 120 }],
    anomalies: [],
    findings: [],
    metrics: {
      ...report.metrics,
      hijackCount: 1,
      focalDeadGazeMs: 5142,
      focalDeadGazeSelector: selector,
      entropy: [
        { frameId: 1, timestampMs: 120, bits: 2.15 },
        { frameId: 2, timestampMs: 5142, bits: 10.03 },
      ],
    },
  });

  const mobile = deviceReportSchema.parse({
    ...desktop,
    device: "mobile",
    viewport: { width: 412, height: 839 },
  });

  await page.setContent(renderHtml(createAuditReport({ desktop: { status: "ok", report: desktop }, mobile: { status: "ok", report: mobile } })));
  await page.emulateMedia({ reducedMotion: "reduce" });

  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 900 });
    for (const deviceName of ["Desktop", "Mobile"] as const) {
      await page.getByRole("button", { name: deviceName, exact: true }).click();
      assert.deepEqual(
        await page.locator("#studio-kpis .kpi-label").allTextContents(),
        ["TTFA", "pCLS", "HJ", "Gaze"],
        `${deviceName} report must display only TTFA, pCLS, HJ, and Gaze KPI cards at ${width}px`,
      );

      const scrubSurface = page.locator("#scrub-surface");
      await scrubSurface.scrollIntoViewIfNeeded();
      const box = await scrubSurface.boundingBox();
      assert.ok(box, `Missing #scrub-surface bounds for ${deviceName} at ${width}px`);
      await page.mouse.move(box.x + box.width * 0.96, box.y + box.height / 2);

      const scrubState = await page.evaluate(() => {
        const preview = document.getElementById("scrub-preview");
        const pill = preview?.querySelector<HTMLElement>(".scrub-preview-pill");
        const eventDot = document.getElementById("scrub-event");
        if (!preview || !pill || !eventDot) throw new Error("Missing scrub preview elements");
        const previewBox = preview.getBoundingClientRect();
        const pillBox = pill.getBoundingClientRect();
        const eventBox = eventDot.getBoundingClientRect();
        const walker = document.createTreeWalker(pill, NodeFilter.SHOW_TEXT);
        const textRects: { left: number; right: number; top: number; bottom: number }[] = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.parentElement?.closest("#scrub-event") || !node.textContent?.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const rect of range.getClientRects()) {
            textRects.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
          }
        }
        return {
          hidden: preview.hidden,
          eventHidden: eventDot.hidden,
          isPortrait: preview.classList.contains("is-portrait"),
          pillText: pill.textContent ?? "",
          previewOverflow: preview.scrollWidth > preview.clientWidth + 1,
          pillOverflow: pill.scrollWidth > pill.clientWidth + 1,
          previewBox: { left: previewBox.left, right: previewBox.right, top: previewBox.top, bottom: previewBox.bottom },
          pillBox: { left: pillBox.left, right: pillBox.right, top: pillBox.top, bottom: pillBox.bottom },
          eventBox: { left: eventBox.left, right: eventBox.right, top: eventBox.top, bottom: eventBox.bottom },
          textRects,
        };
      });

      assert.equal(scrubState.hidden, false, "Scrub preview must be visible on hover");
      assert.equal(scrubState.eventHidden, false, "Scrub event indicator must be visible on hijacked frame");
      assert.equal(scrubState.isPortrait, deviceName === "Mobile");
      assert.ok(scrubState.pillText.includes("5,142 ms"), `Expected 5,142 ms in "${scrubState.pillText}"`);
      assert.ok(scrubState.pillText.includes("10.03 b"), `Expected 10.03 b in "${scrubState.pillText}"`);
      assert.equal(scrubState.previewOverflow, false, `Scrub preview horizontal overflow for ${deviceName} at ${width}px`);
      assert.equal(scrubState.pillOverflow, false, `Scrub preview pill horizontal overflow for ${deviceName} at ${width}px`);
      assert.ok(scrubState.textRects.length > 0, "Expected visible text rects inside scrub preview pill");

      const { previewBox, pillBox, eventBox, textRects } = scrubState;
      assert.ok(
        pillBox.left >= previewBox.left && pillBox.right <= previewBox.right &&
        pillBox.top >= previewBox.top && pillBox.bottom <= previewBox.bottom,
        `Scrub pill escaped preview box for ${deviceName} at ${width}px: ${JSON.stringify({ previewBox, pillBox })}`,
      );
      assert.ok(
        eventBox.left >= previewBox.left && eventBox.right <= previewBox.right &&
        eventBox.left >= pillBox.left - 1 && eventBox.right <= pillBox.right + 1,
        `Scrub event dot escaped bounds for ${deviceName} at ${width}px: ${JSON.stringify({ previewBox, pillBox, eventBox })}`,
      );
      for (const rect of textRects) {
        assert.ok(
          rect.left >= previewBox.left + 1 && rect.right <= previewBox.right - 1 &&
          rect.top >= previewBox.top + 1 && rect.bottom <= previewBox.bottom - 1,
          `Scrub preview text escaped preview box for ${deviceName} at ${width}px: ${JSON.stringify({ previewBox, rect })}`,
        );
        assert.ok(
          rect.left >= pillBox.left - 1 && rect.right <= pillBox.right + 1 &&
          rect.top >= pillBox.top - 1 && rect.bottom <= pillBox.bottom + 1,
          `Scrub preview text escaped pill box for ${deviceName} at ${width}px: ${JSON.stringify({ pillBox, rect })}`,
        );
      }

      await page.mouse.move(0, 0);

      await page.getByRole("button", { name: "Dark", exact: true }).hover();
      await page.getByRole("button", { name: "Explain Gaze", exact: true }).click();

      const tipState = await page.evaluate(() => {
        const tooltip = document.getElementById("pivoi-tooltip");
        const title = tooltip?.querySelector<HTMLElement>(".tip-title");
        const desc = tooltip?.querySelector<HTMLElement>(".tip-desc");
        if (!tooltip || !title || !desc) throw new Error("Missing #pivoi-tooltip elements");
        const tipBox = tooltip.getBoundingClientRect();
        const rectsFor = (el: HTMLElement) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return Array.from(range.getClientRects()).map(r => ({
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
          }));
        };
        return {
          hidden: tooltip.hidden,
          overflow: tooltip.scrollWidth > tooltip.clientWidth + 1,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          tipBox: { left: tipBox.left, right: tipBox.right, top: tipBox.top, bottom: tipBox.bottom },
          titleRects: rectsFor(title),
          descRects: rectsFor(desc),
        };
      });

      assert.equal(tipState.hidden, false, "Explain Gaze tooltip must be open");
      assert.equal(tipState.overflow, false, `#pivoi-tooltip horizontal overflow for ${deviceName} at ${width}px`);
      assert.ok(
        tipState.tipBox.left >= 0 && tipState.tipBox.right <= tipState.innerWidth + 1 &&
        tipState.tipBox.top >= 0 && tipState.tipBox.bottom <= tipState.innerHeight + 1,
        `#pivoi-tooltip escaped viewport for ${deviceName} at ${width}px: ${JSON.stringify(tipState.tipBox)}`,
      );
      for (const rect of [...tipState.titleRects, ...tipState.descRects]) {
        assert.ok(
          rect.left >= tipState.tipBox.left && rect.right <= tipState.tipBox.right &&
          rect.top >= tipState.tipBox.top && rect.bottom <= tipState.tipBox.bottom,
          `#pivoi-tooltip text escaped box for ${deviceName} at ${width}px: ${JSON.stringify({ tipBox: tipState.tipBox, rect })}`,
        );
      }
      assert.ok(
        new Set(tipState.descRects.map(r => Math.round(r.top))).size > 1,
        `Expected .tip-desc long selector to wrap across lines for ${deviceName} at ${width}px`,
      );

      await page.keyboard.press("Escape");
    }
  }
}
