import assert from "node:assert/strict";
import type { Page } from "playwright-core";

export async function verifyReportControls(page: Page): Promise<void> {
  const timeline = page.locator("#timeline");
  const initialFrame = await timeline.inputValue();
  await timeline.press("Home");
  assert.equal(await timeline.inputValue(), "0");
  await timeline.press("ArrowRight");
  assert.equal(await timeline.inputValue(), "1");
  const focus = await timeline.evaluate(node => ({
    keyboard: node === document.activeElement && node.matches(":focus-visible"),
    outerOutline: getComputedStyle(node).outlineStyle !== "none" && parseFloat(getComputedStyle(node).outlineWidth) > 0,
  }));
  assert.deepEqual(focus, { keyboard: true, outerOutline: false });
  await timeline.fill(initialFrame);

  for (const reducedMotion of ["reduce", "no-preference"] as const) {
    await page.emulateMedia({ reducedMotion });
    for (const selector of ["#candidate-drawer", ".details-accordion"]) {
      const panel = page.locator(selector);
      await panel.scrollIntoViewIfNeeded();
      for (const open of [true, false]) {
        const actual = await panel.evaluate(async node => {
          if (!(node instanceof HTMLDetailsElement)) throw new Error("Expected native disclosure");
          const arrow = node.querySelector<SVGElement>(".drawer-chevron")!;
          const height = () => node.getBoundingClientRect().height;
          const before = height();
          const toggled = new Promise<Event>(resolve => node.addEventListener("toggle", resolve, { once: true }));
          node.querySelector("summary")!.click();
          const startedAt = height();
          const track = getComputedStyle(node, "::details-content").transitionProperty.split(", ");
          const transitions = node.getAnimations({ subtree: true }).filter(animation => animation instanceof CSSTransition);
          const properties = transitions.map(transition => transition.transitionProperty);
          await Promise.all([toggled, ...transitions.map(transition => transition.finished)]);
          const transform = getComputedStyle(arrow).transform;
          const matrix = new DOMMatrixReadOnly(transform === "none" ? undefined : transform);
          const after = height();
          return { open: node.open, sizeChange: Math.sign(after - before),
            angle: Math.round(Math.abs(Math.atan2(matrix.b, matrix.a) * 180 / Math.PI)),
            arrowAnimated: properties.includes("transform"), bodyAnimated: track.includes("grid-template-rows") && startedAt === before && after !== before };
        });
        const animated = reducedMotion === "no-preference";
        assert.deepEqual(actual, { open, sizeChange: open ? 1 : -1, angle: open ? 180 : 0,
          arrowAnimated: animated, bodyAnimated: animated }, `${selector} / ${reducedMotion} / open=${open}`);
        if (open && selector === "#candidate-drawer") {
          const expected = Number(await panel.locator("#candidate-count").textContent());
          assert.ok(expected > 0, "Expected the fixture to have focus candidates");
          assert.equal(await panel.locator(".cand-row:visible").count(), expected);
        }
      }
    }
  }
}
