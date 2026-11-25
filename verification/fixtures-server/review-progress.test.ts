import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { publicSheet, readCorpus } from "../golden-eval/corpus.ts";
import { emptyRecord } from "../golden-eval/annotation.ts";
test("PAINT-PROGRESS completed freehand records can seed a continuation page without changing their meaning", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pivoi-paint-progress-")),
    browser = await chromium.launch();
  try {
    const sheet = publicSheet(await readCorpus());
    const sample = sheet.samples[0]!;
    const record = {
      ...emptyRecord(sheet.id, sample, "resume"),
      focusType: "no_clear_focus",
      hijacked: sample.beforeIsBlank ? "not_applicable" : "no",
      reviewedAt: new Date(0).toISOString(),
    };
    const input = join(dir, "seed.jsonl"),
      html = join(dir, "continue.html");
    await writeFile(input, JSON.stringify(record) + "\n");
    await promisify(execFile)(process.execPath, [
      resolve("dist/pivoi.mjs"),
      "review",
      "--bundle",
      "--annotations",
      input,
      "--out",
      html,
    ]);
    const page = await browser.newPage({ offline: true });
    await page.goto(pathToFileURL(html).href);
    assert.match(await page.locator("#progress").innerText(), /1 \//u);
    await page.locator("#next-unreviewed").click();
    await page.locator("#no-focus").click();
    const download = page.waitForEvent("download");
    await page.locator("#export").click();
    const file = join(dir, "out.jsonl");
    await (await download).saveAs(file);
    const rows = (await readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].focusType, record.focusType);
    assert.equal(rows[0].images.after, record.images.after);
    await page.reload();
    assert.match(await page.locator("#progress").innerText(), /2 \//u);
  } finally {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
});
