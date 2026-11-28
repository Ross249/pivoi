import assert from "node:assert/strict";
import { afterAll, beforeAll, test } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, writeFile, rm, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { emptyRecord } from "../golden-eval/annotation.ts";
import { readCorpus, publicSheet } from "../golden-eval/corpus.ts";
import { reviewAssets } from "../golden-eval/review-app.ts";
let browser: Browser, dir: string, url: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "pivoi-audit-ui-"));
  const file = join(dir, "review.html");
  await promisify(execFile)(process.execPath, [resolve("dist/pivoi.mjs"), "review", "--bundle", "--out", file]);
  url = pathToFileURL(file).href;
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});
async function page() {
  const p = await browser.newPage({ offline: true });
  await p.goto(url);
  return p;
}
async function draw(p: Page, target = "#after-paint") {
  await p.locator(target).scrollIntoViewIfNeeded();
  const b = await p.locator(target).boundingBox();
  assert.ok(b);
  await p.mouse.move(b.x + b.width * 0.2, b.y + b.height * 0.2);
  await p.mouse.down();
  await p.mouse.move(b.x + b.width * 0.5, b.y + b.height * 0.5, { steps: 3 });
  await p.mouse.up();
}
async function exported(p: Page) {
  const wait = p.waitForEvent("download");
  await p.locator("#export").click();
  return (await readFile((await (await wait).path())!, "utf8"))
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
}
test("BOX-UI1 a drag creates a normalized rectangle from its endpoints, including reverse drags and cancellation", async () => {
  const p = await page();
  try {
    const target = p.locator("#after-paint");
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    assert.ok(box);
    const move = (x: number, y: number) => p.mouse.move(box.x + box.width * x, box.y + box.height * y);
    await move(0.7, 0.65);
    await p.mouse.down();
    // Only the drag endpoints determine the rectangle.
    await move(0.9, 0.3);
    await move(0.2, 0.25);
    const preview = target.locator("rect.active");
    assert.ok(Math.abs(Number(await preview.getAttribute("width")) - 500) < 2);
    assert.ok(Math.abs(Number(await preview.getAttribute("height")) - 400) < 2);
    await p.mouse.up();
    await p.locator("#complete").click();
    const a = (await exported(p))[0];
    assert.ok(!("source" in a));
    const expected = { x: 0.2, y: 0.25, width: 0.5, height: 0.4 };
    for (const key of ["x", "y", "width", "height"] as const) {
      assert.ok(Math.abs(a.regions[0].rect[key] - expected[key]) < 0.002);
      assert.equal(a.regions[0].rect[key], Math.round(a.regions[0].rect[key] * 100000) / 100000);
    }
    await move(0.3, 0.3);
    await p.mouse.down();
    await move(0.6, 0.6);
    await p.keyboard.press("Escape");
    await p.mouse.up();
    assert.equal(await target.locator("rect").count(), 1);
    assert.match(await p.locator("#answer-status").innerText(), /Completed/u);
    await target.click({ position: { x: box.width * 0.4, y: box.height * 0.4 } });
    assert.equal(await target.locator("rect").count(), 1);
    // Pointer capture must clamp a drag released outside the image.
    await move(0.3, 0.3);
    await p.mouse.down();
    await move(1.2, 1.2);
    await p.mouse.up();
    await p.locator("#complete").click();
    const edge = (await exported(p))[0].regions[1].rect;
    for (const key of ["x", "y", "width", "height"] as const)
      assert.equal(edge[key], Math.round(edge[key] * 100000) / 100000);
    assert.equal(edge.x + edge.width, 1);
    assert.equal(edge.y + edge.height, 1);
    await p.locator("#undo").click();
    assert.equal(await target.locator("rect").count(), 1);
  } finally {
    await p.close();
  }
});

test("BOX-UI2 superseded polygon drafts are rejected and new rectangle drafts survive reload", async () => {
  const p = await page();
  try {
    const sheet = publicSheet(await readCorpus()), s = sheet.samples[0]!;
    const obsolete = {
      ...emptyRecord(sheet.id, s, "rectangle-schema-rejection"),
      schemaVersion: "pivoi-review/4",
      source: "freehand",
      focusType: "regions",
      regions: [{ id: "original", points: [{ x: 0.1, y: 0.1 }, { x: 0.35, y: 0.1 }, { x: 0.2, y: 0.4 }] }],
    };
    await p.addInitScript(({ id, sampleId, obsolete }) => {
      const prefix = "pivoi-paint-" + id;
      localStorage.setItem(prefix + ":active", JSON.stringify(obsolete.reviewer));
      localStorage.setItem(prefix + ":reviewer:" + obsolete.reviewer, JSON.stringify(sampleId));
      const key = prefix + ":reviewer:" + obsolete.reviewer + ":sample:" + sampleId;
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(obsolete));
    }, { id: sheet.id, sampleId: s.id, obsolete });
    await p.reload();
    assert.equal(await p.locator("#after-paint rect").count(), 0);
    assert.match(await p.locator("#notice").innerText(), /saved draft does not match/u);
    await draw(p);
    await p.locator("#complete").click();
    const result = (await exported(p))[0];
    assert.equal(result.schemaVersion, "pivoi-review/5");
    assert.ok(!("source" in result));
    assert.equal(result.regions.length, 1);
    assert.ok(result.regions[0].rect.width > 0 && result.regions[0].rect.height > 0);
    await p.reload();
    assert.equal(await p.locator("#after-paint rect").count(), 1);
  } finally {
    await p.close();
  }
});
test("AUDIT-UI1 typing a name then directly drawing needs no Tab and notes preserve completion", async () => {
  const p = await page();
  try {
    await p.locator("#reviewer").fill("Direct");
    await draw(p);
    assert.equal(await p.locator("#after-paint rect").count(), 1);
    await p.locator("#complete").click();
    if (await p.locator("#details").isHidden()) await p.locator("#details-toggle").click();
    await p.locator("#note").fill("After completing a drawing");
    assert.match(await p.locator("#answer-status").innerText(), /Completed/u);
    await p.locator("#next").click();
    await p.locator("#no-focus").click();
    if (await p.locator("#details").isHidden()) await p.locator("#details-toggle").click();
    await p.locator("#note").fill("After a no-focus judgment");
    assert.match(await p.locator("#answer-status").innerText(), /Completed/u);
    await p.locator("#next").click();
    await p.locator("#invalid").click();
    if (await p.locator("#details").isHidden()) await p.locator("#details-toggle").click();
    await p.locator("#note").fill("After invalidating an image");
    assert.match(await p.locator("#answer-status").innerText(), /Completed/u);
    const rows = await exported(p);
    assert.equal(rows.length, 3);
    assert.ok(rows.every((a) => a.reviewedAt && a.note.startsWith("After")));
  } finally {
    await p.close();
  }
});
test("AUDIT-UI2 continuation completed seed wins over a local unfinished draft", async () => {
  const sheet = publicSheet(await readCorpus()),
    s = sheet.samples[0]!;
  const a = {
    ...emptyRecord(sheet.id, s, "Seed"),
    focusType: "no_clear_focus",
    hijacked: s.beforeIsBlank ? "not_applicable" : "no",
    note: "seed",
    reviewedAt: new Date(100).toISOString(),
  };
  const seed = join(dir, "seed.jsonl"),
    html = join(dir, "seed.html");
  await writeFile(seed, JSON.stringify(a) + "\n");
  await promisify(execFile)(process.execPath, [
    resolve("dist/pivoi.mjs"),
    "review",
    "--bundle",
    "--annotations",
    seed,
    "--out",
    html,
  ]);
  const p = await browser.newPage({ offline: true });
  try {
    await p.addInitScript(({ key, draft }) => localStorage.setItem(key, JSON.stringify(draft)), {
      key: `pivoi-paint-${sheet.id}:reviewer:Seed:sample:${s.id}`,
      draft: { ...a, reviewedAt: null, hijacked: null, note: "old draft" },
    });
    await p.goto(pathToFileURL(html).href);
    assert.match(await p.locator("#progress").innerText(), /1 \//u);
    assert.equal(await p.locator("#note").inputValue(), "seed");
  } finally {
    await p.close();
  }
});
test("AUDIT-UI3 restricted storage still imports every answer in memory and exports it", async () => {
  const sheet = publicSheet(await readCorpus());
  const rows = sheet.samples.slice(0, 2).map((s) => ({
    ...emptyRecord(sheet.id, s, "Quota"),
    focusType: "no_clear_focus",
    hijacked: s.beforeIsBlank ? "not_applicable" : "no",
    reviewedAt: new Date(200).toISOString(),
  }));
  const f = join(dir, "quota.jsonl");
  await writeFile(f, rows.map((a) => JSON.stringify(a)).join("\n"));
  const p = await page();
  try {
    await p.evaluate(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("full", "QuotaExceededError");
      };
    });
    await p.locator("#import").setInputFiles(f);
    await p.waitForFunction(() => document.querySelector("#notice")?.textContent?.match(/Imported/u));
    assert.match(await p.locator("#progress").innerText(), /2 \//u);
    assert.equal((await exported(p)).length, 2);
  } finally {
    await p.close();
  }
});

test("AUDIT-UI4 shortcuts, blank starts, shift recovery, zoom diff and Escape follow the drawing workflow", async () => {
  const p = await page();
  try {
    await p.locator("#reviewer").fill("Keys");
    await p.locator("#reviewer").press("Enter");
    const indices = await p.locator("#corpus").evaluate((el) => {
      const s = JSON.parse(el.textContent!).samples;
      return [
        s.findIndex((r: { beforeIsBlank: boolean }) => r.beforeIsBlank),
        s.findIndex((r: { beforeIsBlank: boolean }) => !r.beforeIsBlank),
      ];
    });
    await p.locator("#sample").selectOption(String(indices[0]));
    assert.equal(await p.locator("#shift-tool").isDisabled(), true);
    assert.match(await p.locator("#shift-status").innerText(), /not applicable/u);
    await draw(p);
    await p.locator("#complete").click();
    assert.equal((await exported(p))[0].hijacked, "not_applicable");
    await p.locator("#sample").selectOption(String(indices[1]));
    assert.match(await p.locator("#shift-status").innerText(), /Draw an after-frame focus/u);
    await draw(p);
    await p.locator("#shift-tool").click();
    await p.locator("#after-paint").click({ position: { x: 80, y: 80 } });
    assert.match(await p.locator("#notice").innerText(), /starting point in Before/u);
    await p.locator("#before-paint").click({ position: { x: 60, y: 60 } });
    await p.locator("#before-paint").click({ position: { x: 80, y: 80 } });
    await p.locator("#after-paint").click({ position: { x: 100, y: 100 } });
    if (await p.locator("#details").isHidden()) await p.locator("#details-toggle").click();
    assert.equal(await p.locator("#clear-shift").isVisible(), true);
    await p.locator("#clear-shift").click();
    assert.equal(await p.locator("#clear-shift").isVisible(), false);
    await p.locator("#draw-tool").click();
    await p.keyboard.press("D");
    await p.locator("#diff").waitFor({ state: "visible" });
    await p.locator("#enlarge").click();
    assert.equal(await p.locator("#zoom-diff").isVisible(), true);
    const box = await p.locator("#zoom-paint").boundingBox();
    assert.ok(box);
    await p.mouse.move(box.x + 50, box.y + 50);
    await p.mouse.down();
    await p.mouse.move(box.x + 80, box.y + 80);
    await p.keyboard.press("Escape");
    await p.mouse.up();
    assert.equal(await p.locator("#zoom").isVisible(), false);
    assert.equal(await p.locator("#after-paint rect").count(), 1);
    await p.locator("#draw-tool").click();
    await p.keyboard.press("Space");
    assert.equal(await p.locator("#pair").getAttribute("data-side"), "before");
    await p.keyboard.press("Space");
    assert.equal(await p.locator("#pair").getAttribute("data-side"), "after");
    await draw(p);
    await p.keyboard.press("Z");
    assert.equal(await p.locator("#after-paint rect").count(), 1);
    await p.keyboard.press("B");
    await p.keyboard.press("Enter");
    assert.match(await p.locator("#answer-status").innerText(), /Completed/u);
    if (await p.locator("#details").isHidden()) await p.locator("#details-toggle").click();
    await p.locator("#note").fill("keys");
    const current = await p.locator("#sample").inputValue();
    for (const key of ["Space", "D", "Z", "B", "Enter", "ArrowLeft", "ArrowRight"])
      await p.locator("#note").press(key);
    assert.equal(await p.locator("#sample").inputValue(), current);
    assert.equal(await p.locator("#after-paint rect").count(), 1);
    await p.locator("#draw-tool").click();
    await p.keyboard.press("ArrowRight");
    assert.equal(await p.locator("#sample").inputValue(), String(Number(current) + 1));
    await p.keyboard.press("ArrowLeft");
    assert.equal(await p.locator("#sample").inputValue(), current);
    await p.locator("#clear").click();
    assert.equal(await p.locator("#after-paint rect").count(), 0);
  } finally {
    await p.close();
  }
});
test("AUDIT-UI5 conflicting, malformed and multi-reviewer imports are atomic; region limit is explicit", async () => {
  const p = await page();
  try {
    await p.locator("#reviewer").fill("Import");
    await draw(p);
    await p.locator("#complete").click();
    const rows = await exported(p),
      a = rows[0];
    const file = join(dir, "conflict.jsonl");
    const importText = async (text: string) => {
      await writeFile(file, text);
      await p.locator("#import").setInputFiles(file);
      await p.waitForFunction(() => !(document.querySelector("#import") as HTMLInputElement).value);
    };
    await importText(
      JSON.stringify({
        ...a,
        regions: [],
        focusType: "no_clear_focus",
        reviewedAt: new Date(1).toISOString(),
      }),
    );
    await p.locator("#sample").selectOption("0");
    assert.equal(await p.locator("#after-paint rect").count(), 1);
    for (const text of [
      "bad json",
      JSON.stringify(a) + "\n" + JSON.stringify({ ...a, reviewer: "Different" }),
      JSON.stringify(a) + "\n" + JSON.stringify(a),
    ]) {
      await importText(text);
      assert.match(await p.locator("#notice").innerText(), /Import failed/u);
      assert.equal(await p.locator("#after-paint rect").count(), 1);
    }
    const full = {
      ...a,
      regions: Array.from({ length: 12 }, (_, i) => ({ ...a.regions[0], id: "r" + i })),
      reviewedAt: new Date(Date.now() + 1000).toISOString(),
    };
    await importText(JSON.stringify(full));
    await p.locator("#sample").selectOption("0");
    await draw(p);
    assert.equal(await p.locator("#after-paint rect").count(), 12);
    assert.match(await p.locator("#notice").innerText(), /up to 12/u);
  } finally {
    await p.close();
  }
});
test("AUDIT-UI6 another tab's note synchronizes without losing completed judgments", async () => {
  const context = await browser.newContext({ offline: true });
  try {
    const a = await context.newPage(),
      b = await context.newPage();
    await a.goto(url);
    await a.locator("#reviewer").fill("Tabs");
    await a.locator("#reviewer").press("Enter");
    await a.locator("#no-focus").click();
    await b.goto(url);
    if (await a.locator("#details").isHidden()) await a.locator("#details-toggle").click();
    await a.locator("#note").fill("Updated elsewhere");
    await b.waitForFunction(
      () => (document.querySelector("#note") as HTMLTextAreaElement).value === "Updated elsewhere",
    );
    assert.match(await b.locator("#answer-status").innerText(), /Completed/u);
  } finally {
    await context.close();
  }
});

test("AUDIT-UI7 touch drags create boxes immediately after entering a name on mobile", async () => {
  const context = await browser.newContext({
    viewport: { width: 412, height: 839 },
    hasTouch: true,
    offline: true,
  });
  try {
    const p = await context.newPage();
    await p.goto(url);
    await p.locator("#reviewer").fill("automated-touch-QA");
    await p.locator("#after-paint").scrollIntoViewIfNeeded();
    const box = await p.locator("#after-paint").boundingBox();
    assert.ok(box);
    const session = await context.newCDPSession(p);
    for (let i = 0; i <= 12; i++) {
      await session.send("Input.dispatchTouchEvent", {
        type: i ? "touchMove" : "touchStart",
        touchPoints: [
          {
            x: box.x + box.width * (0.38 + 0.24 * i / 12),
            y: box.y + box.height * (0.3 + 0.2 * i / 12),
            id: 1,
          },
        ],
      });
    }
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    assert.equal(await p.locator("#after-paint rect").count(), 1);
    await p.locator("#complete").click();
    const rows = await exported(p);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reviewer, "automated-touch-QA");
    assert.ok(rows[0].regions[0].rect.width > 0 && rows[0].regions[0].rect.height > 0);
    assert.ok(!("source" in rows[0]));
  } finally {
    await context.close();
  }
});

test("AUDIT-UI8 first-time reviewers draw without a name or scroll jump and reload their draft", async () => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 412, height: 839 }]) {
    const context = await browser.newContext({ viewport, offline: true });
    try {
      const p = await context.newPage();
      await p.goto(url);
      await p.locator("#after-paint").scrollIntoViewIfNeeded();
      const y = await p.evaluate(() => scrollY);
      if (viewport.width < 700) assert.ok(y > 0);
      await draw(p);
      assert.equal(await p.locator("#after-paint rect").count(), 1);
      assert.ok(Math.abs((await p.evaluate(() => scrollY)) - y) < 2, "drawing must not scroll to the reviewer field");
      const reviewer = await p.locator("#reviewer").inputValue();
      assert.ok(reviewer.trim());
      await p.reload();
      assert.equal(await p.locator("#reviewer").inputValue(), reviewer);
      assert.equal(await p.locator("#after-paint rect").count(), 1);
      await p.locator("#complete").click();
      const rows = await exported(p);
      assert.equal(rows[0].reviewer, reviewer);
      assert.equal(rows[0].regions.length, 1);
    } finally {
      await context.close();
    }
  }
});

test("AUDIT-UI9 queue filters preserve judgments and removing the last region exits shift mode", async () => {
  const p = await page();
  try {
    const index = await p.locator("#corpus").evaluate((el) =>
      JSON.parse(el.textContent!).samples.findIndex((s: { beforeIsBlank: boolean }) => !s.beforeIsBlank),
    );
    await p.locator("#sample").selectOption(String(index));
    const id = await p.locator("#title").innerText();
    await draw(p);
    await p.locator("#complete").click();
    await p.locator("#queue-open").click();
    await p.locator("#queue-filter").selectOption("complete");
    assert.equal(await p.locator(".queue-case").count(), 1);
    await p.locator("#queue-search").fill(id);
    await p.keyboard.press("ArrowRight");
    assert.equal(await p.locator("#sample").inputValue(), String(index));
    await p.locator(".queue-case").click();
    assert.equal(await p.locator("#queue").isVisible(), false);
    assert.match(await p.locator("#answer-status").innerText(), /Completed/u);
    await p.locator("#shift-tool").click();
    await p.locator("#details-toggle").click();
    await p.getByRole("button", { name: "Remove region 1", exact: true }).click();
    assert.equal(await p.locator("#draw-tool").getAttribute("aria-pressed"), "true");
    assert.equal(await p.locator("#complete").isDisabled(), true);
    await p.locator("#undo").click();
    assert.equal(await p.locator("#after-paint rect").count(), 1);
    await p.locator("#complete").click();
    await p.locator("#json-open").click();
    const answer = JSON.parse(await p.locator("#json-record").innerText());
    assert.equal(answer.sampleId, id);
    assert.equal(answer.regions.length, 1);
    assert.ok(answer.reviewedAt);
    await p.keyboard.press("Escape");
    assert.equal((await exported(p)).length, 1);
  } finally {
    await p.close();
  }
});

test("AUDIT-UI10 the desktop workspace fits and mobile header controls remain reachable", async () => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const p = await browser.newPage({ viewport, offline: true });
    try {
      await p.goto(url);
      const size = await p.evaluate(() => ({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight }));
      assert.ok(size.width <= viewport.width);
      if (viewport.width > 800) assert.ok(size.height <= viewport.height);
      for (const id of ["help-open", "json-open"]) {
        const b = await p.locator("#" + id).boundingBox();
        assert.ok(b && b.width >= 30 && b.x + b.width <= viewport.width);
      }
    } finally {
      await p.close();
    }
  }
});

test("AUDIT-UI11 a 100-case plan keeps uncaptured slots out of annotations and exports", async () => {
  const root = join(dir, "planned-corpus");
  const template = resolve("verification/golden-eval");
  await cp(template, root, { recursive: true });
  const sheet = publicSheet(await readCorpus(root));
  const plan = [
    ...sheet.samples.map(({ id, site, url, device }) => ({ id, site, url, device })),
    ...Array.from({ length: 100 - sheet.samples.length }, (_, i) => ({
      id: "PENDING-" + i, site: "Planned site " + i, url: "https://example.com/", device: "desktop",
      expectedCue: "Never show this to an annotator",
    })),
  ];
  await writeFile(join(root, "review-plan.json"), JSON.stringify(plan));
  const assets = await reviewAssets(root, resolve("dist/review-client.js"), true, template);
  assert.ok(!assets.html.includes("Never show this to an annotator"));
  const file = join(dir, "planned.html");
  await writeFile(file, assets.html);
  const p = await browser.newPage({ offline: true });
  try {
    await p.goto(pathToFileURL(file).href);
    assert.equal(await p.locator("#progress").innerText(), "0 / 100");
    await p.locator("#queue-open").click();
    assert.equal(await p.locator(".queue-case").count(), 100);
    assert.equal(await p.locator(".queue-case:disabled").count(), 100 - sheet.samples.length);
    await p.locator("#queue-filter").selectOption("capture");
    assert.equal(await p.locator(".queue-case:enabled").count(), 0);
    await p.locator("#queue-filter").selectOption("pending");
    assert.equal(await p.locator(".queue-case").count(), sheet.samples.length);
    await p.keyboard.press("Escape");
    await p.locator("#no-focus").click();
    assert.equal(await p.locator("#progress").innerText(), "1 / 100");
    const rows = await exported(p);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sampleId, sheet.samples[0]!.id);
    assert.match(await p.locator("#notice").innerText(), /planned cases await capture/u);
  } finally {
    await p.close();
  }
  await writeFile(join(root, "review-plan.json"), JSON.stringify(plan.slice(1)));
  await assert.rejects(reviewAssets(root, resolve("dist/review-client.js"), true, template), /every ready sample/u);
});
