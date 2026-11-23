import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { emptyRecord } from "../golden-eval/annotation.ts";
import { readCorpus, publicSheet } from "../golden-eval/corpus.ts";
let browser: Browser, dir: string, url: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "pivoi-audit-ui-"));
  const file = join(dir, "review.html");
  await promisify(execFile)(process.execPath, [resolve("pivoi.mjs"), "review", "--bundle", "--out", file]);
  url = pathToFileURL(file).href;
  browser = await chromium.launch();
});
after(async () => {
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
  for (const [x, y] of [
    [0.5, 0.2],
    [0.5, 0.5],
    [0.2, 0.5],
    [0.2, 0.2],
  ])
    await p.mouse.move(b.x + b.width * x!, b.y + b.height * y!, { steps: 3 });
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
test("AUDIT-UI1 typing a name then directly drawing needs no Tab and notes preserve completion", async () => {
  const p = await page();
  try {
    await p.locator("#reviewer").fill("Direct");
    await draw(p);
    assert.equal(await p.locator("#after-paint polygon").count(), 1);
    await p.locator("#complete").click();
    await p.locator("#note").fill("After completing a drawing");
    assert.match(await p.locator("#answer-status").innerText(), /已完成/u);
    await p.locator("#next").click();
    await p.locator("#no-focus").click();
    await p.locator("#note").fill("After a no-focus judgment");
    assert.match(await p.locator("#answer-status").innerText(), /已完成/u);
    await p.locator("#next").click();
    await p.locator("#invalid").click();
    await p.locator("#note").fill("After invalidating an image");
    assert.match(await p.locator("#answer-status").innerText(), /已完成/u);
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
    resolve("pivoi.mjs"),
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
    assert.match(await p.locator("#progress").innerText(), /已審 1/u);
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
    await p.waitForFunction(() => document.querySelector("#notice")?.textContent?.match(/匯入/u));
    assert.match(await p.locator("#progress").innerText(), /已審 2/u);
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
    assert.match(await p.locator("#shift-status").innerText(), /不適用/u);
    await draw(p);
    await p.locator("#complete").click();
    assert.equal((await exported(p))[0].hijacked, "not_applicable");
    await p.locator("#sample").selectOption(String(indices[1]));
    assert.match(await p.locator("#shift-status").innerText(), /先圈選/u);
    await draw(p);
    await p.locator("#shift-tool").click();
    await p.locator("#after-paint").click({ position: { x: 80, y: 80 } });
    assert.match(await p.locator("#notice").innerText(), /先點前幀/u);
    await p.locator("#before-paint").click({ position: { x: 60, y: 60 } });
    await p.locator("#before-paint").click({ position: { x: 80, y: 80 } });
    await p.locator("#after-paint").click({ position: { x: 100, y: 100 } });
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
    assert.equal(await p.locator("#after-paint polygon").count(), 1);
    await p.locator("#draw-tool").click();
    await p.keyboard.press("Space");
    assert.equal(await p.locator("#pair").getAttribute("data-side"), "before");
    await p.keyboard.press("Space");
    assert.equal(await p.locator("#pair").getAttribute("data-side"), "after");
    await draw(p);
    await p.keyboard.press("Z");
    assert.equal(await p.locator("#after-paint polygon").count(), 1);
    await p.keyboard.press("B");
    await p.keyboard.press("Enter");
    assert.match(await p.locator("#answer-status").innerText(), /已完成/u);
    await p.locator("#note").fill("keys");
    const current = await p.locator("#sample").inputValue();
    for (const key of ["Space", "D", "Z", "B", "Enter", "ArrowLeft", "ArrowRight"])
      await p.locator("#note").press(key);
    assert.equal(await p.locator("#sample").inputValue(), current);
    assert.equal(await p.locator("#after-paint polygon").count(), 1);
    await p.locator("#draw-tool").click();
    await p.keyboard.press("ArrowRight");
    assert.equal(await p.locator("#sample").inputValue(), String(Number(current) + 1));
    await p.keyboard.press("ArrowLeft");
    assert.equal(await p.locator("#sample").inputValue(), current);
    await p.locator("#clear").click();
    assert.equal(await p.locator("#after-paint polygon").count(), 0);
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
    assert.equal(await p.locator("#after-paint polygon").count(), 1);
    for (const text of [
      "bad json",
      JSON.stringify(a) + "\n" + JSON.stringify({ ...a, reviewer: "Different" }),
      JSON.stringify(a) + "\n" + JSON.stringify(a),
    ]) {
      await importText(text);
      assert.match(await p.locator("#notice").innerText(), /匯入失敗/u);
      assert.equal(await p.locator("#after-paint polygon").count(), 1);
    }
    const full = {
      ...a,
      regions: Array.from({ length: 12 }, (_, i) => ({ ...a.regions[0], id: "r" + i })),
      reviewedAt: new Date(Date.now() + 1000).toISOString(),
    };
    await importText(JSON.stringify(full));
    await p.locator("#sample").selectOption("0");
    await draw(p);
    assert.equal(await p.locator("#after-paint polygon").count(), 12);
    assert.match(await p.locator("#notice").innerText(), /最多.*12/u);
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
    await a.locator("#note").fill("Updated elsewhere");
    await b.waitForFunction(
      () => (document.querySelector("#note") as HTMLTextAreaElement).value === "Updated elsewhere",
    );
    assert.match(await b.locator("#answer-status").innerText(), /已完成/u);
  } finally {
    await context.close();
  }
});

test("AUDIT-UI7 touch strokes work immediately after entering a name on mobile", async () => {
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
    for (let i = 0; i <= 24; i++) {
      const angle = (i * Math.PI * 2) / 24;
      await session.send("Input.dispatchTouchEvent", {
        type: i ? "touchMove" : "touchStart",
        touchPoints: [
          {
            x: box.x + box.width * (0.5 + 0.12 * Math.cos(angle)),
            y: box.y + box.height * (0.4 + 0.1 * Math.sin(angle)),
            id: 1,
          },
        ],
      });
    }
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    assert.equal(await p.locator("#after-paint polygon").count(), 1);
    await p.locator("#complete").click();
    const rows = await exported(p);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reviewer, "automated-touch-QA");
    assert.ok(rows[0].regions[0].points.length > 10);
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
      assert.ok(y > 0);
      await draw(p);
      assert.equal(await p.locator("#after-paint polygon").count(), 1);
      assert.ok(Math.abs((await p.evaluate(() => scrollY)) - y) < 2, "drawing must not scroll to the reviewer field");
      const reviewer = await p.locator("#reviewer").inputValue();
      assert.ok(reviewer.trim());
      await p.reload();
      assert.equal(await p.locator("#reviewer").inputValue(), reviewer);
      assert.equal(await p.locator("#after-paint polygon").count(), 1);
      await p.locator("#complete").click();
      const rows = await exported(p);
      assert.equal(rows[0].reviewer, reviewer);
      assert.equal(rows[0].regions.length, 1);
    } finally {
      await context.close();
    }
  }
});
