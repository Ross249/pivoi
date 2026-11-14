import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { capturePage } from "../src/capture";

let directory: string;
beforeAll(async () => {
  const base = join(homedir(), "Downloads/lighthouse-vai/smoke");
  await mkdir(base, { recursive: true });
  directory = await mkdtemp(join(base, "browser-viewport-"));
});
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

for (const device of ["desktop", "mobile"] as const) for (const meta of [true, false]) {
  test(`full Chromium keeps ${device} viewport pixels and DOM aligned across scroll (meta=${meta})`, async () => {
    const output = join(directory, `${device}-${meta}`), observed: { width: number; height: number; scale: number; dpr: number; scrollY: number }[] = [];
    const html = `${meta ? '<meta name="viewport" content="width=device-width, initial-scale=1">' : ""}
      <style>html,body{margin:0}body{height:300vh;background:linear-gradient(red,cyan)}
      #top{position:fixed;left:0;top:0;width:32px;height:32px;background:red}
      #corner{position:fixed;right:0;bottom:0;width:32px;height:32px;background:lime;border:0;padding:0}</style>
      <div id="top"></div><button id="corner" aria-label="Corner target"></button>`;
    const result = await capturePage({ url: "https://93.184.216.34/fixture", device, analyzer: "heuristic", durationMs: 3000,
      intervalMs: 100, topN: 3, ready: { type: "window-flag", name: "appReady" } }, output, undefined, {
      setupContext: async context => {
        await context.route("https://93.184.216.34/**", route => route.fulfill({ contentType: "text/html", body: html }));
        const create = context.newCDPSession.bind(context);
        context.newCDPSession = async page => {
          const session = await create(page), send = session.send.bind(session) as (method: string, params?: object, options?: object) => Promise<unknown>;
          let screenshots = 0;
          session.send = (async (method: string, params?: { expression?: string }, options?: object) => {
            if (method === "Runtime.evaluate" && params?.expression?.includes("__vaiSnapshot")) {
              const value = await send(method, { ...params, expression: `({ ...(${params.expression}), viewport:document.querySelector('#corner')?{width:innerWidth,height:innerHeight,scale:visualViewport.scale,dpr:devicePixelRatio,scrollY}:null })` }, options) as { result?: { value?: { viewport?: typeof observed[number] } } };
              if (value.result?.value?.viewport) observed.push(value.result.value.viewport);
              return value;
            }
            if (method !== "Page.captureScreenshot") return send(method, params, options);
            const index = ++screenshots;
            if (index === 3) await send("Runtime.evaluate", { expression: "window.appReady=true" });
            const png = await send(method, params, options);
            if (index === 2) await send("Runtime.evaluate", { expression: "scrollTo(0,120);document.querySelector('#top').style.background='blue'" });
            return png;
          }) as typeof session.send;
          return session;
        };
      },
    });
    expect(result.browser).toMatchObject({ channel: "chromium", headless: true });
    expect(result.browser?.version).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(result.frames).toHaveLength(3);
    expect(result.frames[0].timestampMs).toBe(0);
    expect(observed.some(value => value.scrollY === 120)).toBe(true);
    const geometry = observed.map(({ scrollY: _scrollY, ...value }) => value);
    expect(geometry.length).toBeGreaterThan(1);
    expect(geometry.every(value => JSON.stringify(value) === JSON.stringify(geometry[0]))).toBe(true);
    for (const [index, frame] of result.frames.entries()) {
      const { data, info } = await sharp(join(output, frame.screenshot)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      expect([info.width, info.height]).toEqual([result.viewport.width, result.viewport.height]);
      const pixel = (x: number, y: number) => [...data.subarray((Math.floor(y) * info.width + Math.floor(x)) * 3, (Math.floor(y) * info.width + Math.floor(x)) * 3 + 3)];
      if (index === 0) { expect(data.every(value => value === 255)).toBe(true); continue; }
      expect(pixel(2, 2)).toEqual(index === 1 ? [255, 0, 0] : [0, 0, 255]);
      // These pixels must be painted, not white padding to the requested size.
      expect(pixel(info.width - 2, info.height - 2)).toEqual([0, 255, 0]);
      const corner = frame.regions.find(region => region.selector === "#corner")!;
      expect(corner).toBeDefined();
      expect(pixel(corner.bbox.x + corner.bbox.width / 2, corner.bbox.y + corner.bbox.height / 2)).toEqual([0, 255, 0]);
    }
  }, 15_000);
}
