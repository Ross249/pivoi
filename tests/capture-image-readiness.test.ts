import { expect, test } from "bun:test";
import { chromium, type Route } from "playwright";
import sharp from "sharp";
import { installCaptureObserver } from "../src/capture-observer";

test("unloaded and broken image resources do not become media targets while independent CSS paint remains eligible", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    let pending!: Route, requested!: () => void;
    const request = new Promise<void>(resolve => { requested = resolve; });
    await page.exposeBinding("__vaiEvent", () => {});
    await page.addInitScript(installCaptureObserver, { width: 800, height: 600 });
    await page.route("https://fixture.test/pending.png", route => { pending = route; requested(); });
    await page.route("https://fixture.test/", route => route.fulfill({ contentType: "text/html", body: `<style>img{width:64px;height:64px;margin:20px}#painted{background:rgb(220,30,20)}#gradient{background-image:linear-gradient(red,blue)}</style>
      <img id="pending" src="https://fixture.test/pending.png"><img id="broken" src="data:image/png;base64,broken"><img id="empty"><img id="painted"><img id="gradient">` }));
    await page.goto("https://fixture.test/", { waitUntil: "domcontentloaded" });
    await request;
    const snapshot = () => page.evaluate(() => window.__vaiSnapshot({ type: "timeout" }));
    const before = await snapshot();
    expect(before.regions.filter(region => region.tag === "img" && region.kind === "media").map(region => region.selector)).toEqual(["#gradient"]);
    expect(before.regions.some(region => region.selector === "#painted" && region.kind === "surface")).toBe(true);
    const pixels = await sharp({ create: { width: 16, height: 16, channels: 3, background: "blue" } }).png().toBuffer();
    await pending.fulfill({ contentType: "image/png", body: pixels });
    await page.locator("#pending").evaluate(async element => { await (element as HTMLImageElement).decode(); });
    const after = await snapshot();
    expect(after.regions.filter(region => region.tag === "img" && region.kind === "media").map(region => region.selector).sort()).toEqual(["#gradient", "#pending"]);
    expect(after.regions.find(region => region.selector === "#pending")?.bbox.width).toBe(64);
  } finally { await browser.close(); }
}, 15_000);
