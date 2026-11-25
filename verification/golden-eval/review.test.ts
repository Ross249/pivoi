import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, test } from "bun:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { chromium, type Browser, type Page } from "playwright-core";
let browser: Browser, folder: string, url: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "pivoi-paint-"));
  const file = process.env.PIVOI_REVIEW_HTML ?? join(folder, "review.html");
  if (!process.env.PIVOI_REVIEW_HTML)
    await promisify(execFile)(process.execPath, [resolve("dist/pivoi.mjs"), "review", "--bundle", "--out", file]);
  url = pathToFileURL(file).href;
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  if (folder) await rm(folder, { recursive: true, force: true });
});
async function pageAt(width = 1440, height = 900) {
  const page = await browser.newPage({ viewport: { width, height }, offline: true });
  await page.goto(url);
  return page;
}
async function name(page: Page, value = "Painter") {
  await page.locator("#reviewer").fill(value);
  await page.locator("#reviewer").press("Enter");
}
async function pick(page: Page, width: number) {
  const index = await page
    .locator("#corpus")
    .evaluate(
      (el, w) =>
        JSON.parse(el.textContent!).samples.findIndex(
          (s: { viewport: { width: number }; beforeIsBlank: boolean }) =>
            s.viewport.width === w && !s.beforeIsBlank,
        ),
      width,
    );
  assert.ok(index >= 0);
  await page.locator("#sample").selectOption(String(index));
  await page.locator("#after").evaluate(async (el) => (el as HTMLImageElement).decode());
  return index;
}
async function drawBox(page: Page, target = "#after-paint", x = 0.43, y = 0.4) {
  await page.locator(target).scrollIntoViewIfNeeded();
  const b = await page.locator(target).boundingBox();
  assert.ok(b);
  await page.mouse.move(b.x + b.width * (x - 0.12), b.y + b.height * (y - 0.1));
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * (x + 0.12), b.y + b.height * (y + 0.1), { steps: 4 });
  await page.mouse.up();
}
async function exported(page: Page, name = "painted.jsonl") {
  const saving = page.waitForEvent("download");
  await page.locator("#export").click();
  const path = join(folder, name);
  await (await saving).saveAs(path);
  return {
    path,
    rows: (await readFile(path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  };
}
test("PAINT-UI1 rectangular regions replace candidate choices and survive reload, export and import", async () => {
  const page = await pageAt();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    assert.equal(await page.locator("#draw-tool").count(), 1);
    assert.equal(await page.locator('input[type="radio"],#choices,[data-candidate]').count(), 0);
    await name(page);
    const index = await pick(page, 1440);
    const masked = await page.locator("#corpus").textContent();
    assert.doesNotMatch(masked ?? "", /"(?:candidates|weight|motion|transition|state|dom)"\s*:/u);
    await drawBox(page);
    await drawBox(page, "#after-paint", 0.72, 0.65);
    assert.equal(await page.locator("#after-paint polygon").count(), 2);
    await page.locator("#undo").click();
    assert.equal(await page.locator("#after-paint polygon").count(), 1);
    await page.locator("#enlarge").click();
    await drawBox(page, "#zoom-paint", 0.72, 0.65);
    await page.locator("#close").click();
    assert.equal(await page.locator("#after-paint polygon").count(), 2);
    await page.locator("#shift-tool").click();
    await page.locator("#before-paint").click({ position: { x: 60, y: 55 } });
    await page.locator("#after-paint").click({ position: { x: 150, y: 160 } });
    if (await page.locator("#details").isHidden()) await page.locator("#details-toggle").click();
    await page.locator("#note").fill("Independent regions");
    await page.locator("#complete").click();
    await page.reload();
    assert.equal(await page.locator("#sample").inputValue(), String(index));
    assert.equal(await page.locator("#after-paint polygon").count(), 2);
    const { path, rows } = await exported(page);
    assert.equal(rows.length, 1);
    const a = rows[0];
    assert.equal(a.schemaVersion, "pivoi-review/4");
    assert.equal(a.regions.length, 2);
    assert.equal(a.hijacked, "yes");
    assert.ok(a.attentionShift);
    assert.equal(a.source, "rectangle");
    assert.ok(a.regions.every((r: { points: unknown[] }) => r.points.length === 4));
    assert.ok(
      a.regions[0].points.every(
        (p: { x: number; y: number }) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1,
      ),
    );
    assert.ok(!("candidateIndex" in a) && !("presentedCandidateOrder" in a));
    const second = await pageAt();
    try {
      await second.locator("#import").setInputFiles(path);
      await second.waitForFunction(() => document.querySelector("#notice")?.textContent?.includes("Imported"));
      await second.locator("#sample").selectOption(String(index));
      assert.equal(await second.locator("#after-paint polygon").count(), 2);
    } finally {
      await second.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});
for (const [width, height] of [
  [1440, 900],
  [412, 839],
] as const)
  test(`PAINT-UI2 normalized drawing alignment at ${width}×${height}, resize and offline diff`, async () => {
    const page = await pageAt(width, height);
    try {
      await name(page, "Geometry");
      await pick(page, width);
      await drawBox(page);
      for (const screenWidth of [width, Math.round(width * 0.8)]) {
        await page.setViewportSize({ width: screenWidth, height });
        const error = await page.evaluate(() => {
          const image = document.querySelector("#after")!.getBoundingClientRect(),
            layer = document.querySelector("#after-paint")!.getBoundingClientRect();
          return Math.max(
            Math.abs(image.x - layer.x),
            Math.abs(image.y - layer.y),
            Math.abs(image.width - layer.width),
            Math.abs(image.height - layer.height),
          );
        });
        assert.ok(error < 1.5, String(error));
      }
      await page.setViewportSize({ width, height });
      await page.locator("#diff-toggle").check();
      await page.locator("#diff").waitFor({ state: "visible" });
      await page.locator("#replay").click();
      await page.waitForFunction(
        () => document.querySelector("#pair")?.getAttribute("data-side") === "after",
      );
      await page.locator("#mode").click();
      await page.locator("#complete").click();
      const { rows } = await exported(page, `geometry-${width}.jsonl`);
      assert.equal(rows[0].viewedDiff, true);
      assert.ok(Math.abs(rows[0].regions[0].points[0].x - 0.31) < 0.01);
      assert.ok(Math.abs(rows[0].regions[0].points[0].y - 0.3) < 0.01);
      await page.locator("#mode").click();
      await drawBox(page);
      await page.locator("#complete").click();
      const flip = await exported(page, `flip-${width}.jsonl`);
      assert.ok(Math.abs(flip.rows[0].regions.at(-1).points[0].x - 0.31) < 0.01);
      assert.ok(Math.abs(flip.rows[0].regions.at(-1).points[0].y - 0.3) < 0.01);
      const evidence = process.env.PIVOI_VERIFY_DIR ?? process.env.PIVOI_REVIEW_EVIDENCE;
      if (evidence) await page.screenshot({ path: join(evidence, `paint-${width}.png`), fullPage: true });
    } finally {
      await page.close();
    }
  });
test("PAINT-UI3 no-change, invalid samples and incomplete drawings retain distinct meanings", async () => {
  const page = await pageAt();
  try {
    await name(page, "States");
    await page.locator("#no-focus").click();
    await page.locator("#next").click();
    await drawBox(page);
    await page.reload();
    assert.equal(await page.locator("#after-paint polygon").count(), 1);
    const result = await exported(page, "partial.jsonl");
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].focusType, "no_clear_focus");
    assert.match(await page.locator("#notice").innerText(), /[0-9]+ cases remain pending/u);
    await page.locator("#invalid").click();
    const invalid = await exported(page, "invalid.jsonl");
    assert.equal(invalid.rows[1].focusType, "invalid_sample");
    assert.equal(invalid.rows[1].regions.length, 0);
    await page.locator("#undo").click();
    assert.equal(await page.locator("#after-paint polygon").count(), 1);
  } finally {
    await page.close();
  }
});
test("PAINT-UI4 the local review server exposes images and omits model and DOM files", async () => {
  const proc = spawn(process.execPath, [resolve("dist/pivoi.mjs"), "review", "--port", "0", "--no-open"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = createInterface({ input: proc.stdout });
  try {
    let origin = "";
    for await (const line of lines) {
      const m = /http:\/\/127\.0\.0\.1:\d+/u.exec(line);
      if (m) {
        origin = m[0];
        break;
      }
    }
    assert.ok(origin);
    const html = await (await fetch(origin)).text();
    assert.ok(!html.includes("data:image/webp;base64,"));
    assert.equal((await fetch(origin + "/dataset.jsonl")).status, 404);
    assert.equal((await fetch(origin + "/dom/test.json")).status, 404);
    const page = await browser.newPage();
    try {
      await page.goto(origin);
      const src = await page.locator("#after").getAttribute("src");
      assert.match(src ?? "", /^images\/[a-f0-9]{64}\.webp$/u);
      assert.equal((await fetch(origin + "/" + src)).headers.get("content-type"), "image/webp");
    } finally {
      await page.close();
    }
  } finally {
    lines.close();
    const closed = new Promise<void>((resolve) => proc.once("close", () => resolve()));
    proc.kill();
    await closed;
  }
});
test("PAINT-UI5 separate tabs preserve separate samples and a changed reviewer has isolated drawings", async () => {
  const context = await browser.newContext({ offline: true });
  try {
    const a = await context.newPage(),
      b = await context.newPage();
    await a.goto(url);
    await name(a, "active");
    await b.goto(url);
    await a.locator("#no-focus").click();
    await b.locator("#next").click();
    await b.locator("#invalid").click();
    await a.reload();
    assert.match(await a.locator("#progress").innerText(), /2 \//u);
    await name(a, "another");
    assert.match(await a.locator("#progress").innerText(), /0 \//u);
    await name(a, "active");
    assert.match(await a.locator("#progress").innerText(), /2 \//u);
  } finally {
    await context.close();
  }
});
