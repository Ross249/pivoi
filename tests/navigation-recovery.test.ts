import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { request } from "node:http";
import { chromium } from "playwright";
import { capturePage } from "../src/capture";
import { parseConfig } from "../src/config";

let directory: string;
beforeAll(async () => {
  const base = join(homedir(), "Downloads/lighthouse-vai/smoke");
  await mkdir(base, { recursive: true });
  directory = await mkdtemp(join(base, "navigation-recovery-"));
});
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

for (const failure of ["pending-error-document", "no-error-document", "interrupted-reset"] as const) {
  test(`HTTP recovery settles ${failure} before its only network retry`, async () => {
    const calls: string[] = [], commits: string[] = [];
    let initialSettled = failure !== "pending-error-document", httpWhileInitialPending = false;
    let releaseRequest!: () => void;
    const requested = new Promise<void>(resolve => { releaseRequest = resolve; });
    const output = join(directory, failure);
    const result = await capturePage(parseConfig({ url: "93.184.216.34/fixture", device: "desktop", analyzer: "heuristic",
      durationMs: 2000, intervalMs: 100, topN: 3, ready: { type: "window-flag", name: "appReady" } }), output, undefined, {
      setupContext: async context => {
        await context.route("https://93.184.216.34/**", async route => {
          releaseRequest();
          // The rejected caller must not imply Chromium has finished its old
          // navigation. Deliver that failure after recovery could have begun.
          await Bun.sleep(120);
          await route.abort("connectionrefused").catch(() => {});
        });
        await context.route("http://93.184.216.34/**", route => route.fulfill({ contentType: "text/html",
          body: '<style>body{margin:0;background:blue}</style><h1 id="ready">Recovered</h1><script>setTimeout(()=>window.appReady=true,250)</script>' }));
        const newPage = context.newPage.bind(context);
        context.newPage = async () => {
          const page = await newPage(), goto = page.goto.bind(page);
          page.on("framenavigated", frame => { if (frame === page.mainFrame()) commits.push(frame.url()); });
          page.goto = async (url, options) => {
            calls.push(url);
            if (url.startsWith("https:")) {
              if (failure === "pending-error-document") {
                void goto(url, options).catch(() => {}).finally(() => { initialSettled = true; });
                await requested;
              }
              throw new Error(`goto: net::ERR_CONNECTION_REFUSED at ${url}`);
            }
            if (url === "about:blank" && failure === "interrupted-reset") {
              void goto(url, options).catch(() => {});
              throw new Error('goto: Navigation to "about:blank" is interrupted by another navigation to "chrome-error://chromewebdata/"');
            }
            if (url.startsWith("http:")) httpWhileInitialPending = !initialSettled;
            return goto(url, options);
          };
          return page;
        };
      },
    });
    expect(calls).toEqual(["https://93.184.216.34/fixture", "about:blank", "http://93.184.216.34/fixture"]);
    expect(httpWhileInitialPending).toBe(false);
    expect(commits.indexOf("about:blank")).toBeLessThan(commits.indexOf("http://93.184.216.34/fixture"));
    if (failure === "no-error-document") expect(commits.some(url => url.startsWith("chrome-error:"))).toBe(false);
    expect(result.readyReached).toBe(true);
    expect(result.finalUrl).toBe("http://93.184.216.34/fixture");
    expect(result.frames.filter(frame => frame.timestampMs === 0)).toHaveLength(1);
    expect(result.warnings.filter(warning => warning.includes("Retrying once using HTTP"))).toHaveLength(1);
    for (const frame of result.frames.slice(1)) {
      const pixel = await sharp(join(output, frame.screenshot)).extract({ left: 400, top: 400, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
      expect([...pixel]).toEqual([0, 0, 255]);
    }
  }, 15_000);
}

test("an unfinished reset cannot start an HTTP retry beyond the original deadline", async () => {
  const calls: string[] = [];
  let startedAt = 0, commandsAfterStall = 0, stalled = false;
  let failure: unknown;
  try { await capturePage(parseConfig({ url: "93.184.216.34/fixture", device: "desktop", analyzer: "heuristic",
    durationMs: 1000, intervalMs: 100, topN: 3, ready: { type: "timeout" } }), join(directory, "stalled-recovery"), undefined, {
    onFrame: frame => { if (frame.timestampMs === 0) startedAt = Date.now(); },
    setupContext: async context => {
      const newPage = context.newPage.bind(context);
      context.newPage = async () => {
        const page = await newPage();
        page.goto = async url => {
          calls.push(url);
          if (url === "about:blank") { stalled = true; return new Promise(() => {}); }
          throw new Error(`goto: net::ERR_CONNECTION_REFUSED at ${url}`);
        };
        return page;
      };
      const create = context.newCDPSession.bind(context);
      context.newCDPSession = async page => {
        const session = await create(page), send = session.send.bind(session);
        session.send = ((method, params, options) => {
          if (stalled) commandsAfterStall++;
          return send(method, params, options);
        }) as typeof session.send;
        return session;
      };
    },
  }); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain("Navigation failed");
  expect(calls).toEqual(["https://93.184.216.34/fixture", "about:blank"]);
  expect(commandsAfterStall).toBe(0);
  expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1000);
  expect(Date.now() - startedAt).toBeLessThan(1700);
}, 15_000);


test("an unrelated browser proxy denial stays blocked without cancelling an eligible fallback", async () => {
  let privateHits = 0, proxyUrl = "", deniedStatus = 0;
  const calls: string[] = [];
  const privateServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { privateHits++; return new Response("forbidden"); } });
  const originalLaunch = chromium.launch.bind(chromium);
  const launch = spyOn(chromium, "launch").mockImplementation(options => {
    proxyUrl = options?.proxy?.server ?? "";
    return originalLaunch(options);
  });
  try {
    const result = await capturePage(parseConfig({ url: "93.184.216.34/fixture", device: "desktop", analyzer: "heuristic",
      durationMs: 1500, intervalMs: 100, topN: 3, ready: { type: "selector", selector: "#ready" } }), join(directory, "blocked-probe"), undefined, {
      setupContext: async context => {
        await context.route("http://93.184.216.34/**", route => route.fulfill({ contentType: "text/html", body: '<h1 id="ready">HTTP content</h1>' }));
        const newPage = context.newPage.bind(context);
        context.newPage = async () => {
          const page = await newPage(), goto = page.goto.bind(page);
          page.goto = async (url, options) => {
            calls.push(url);
            if (url.startsWith("https:")) throw new Error(`goto: net::ERR_CONNECTION_REFUSED at ${url}`);
            if (url === "about:blank") deniedStatus = await new Promise<number>((resolve, reject) => {
              const probe = request(proxyUrl, { path: privateServer.url.href }, response => {
                response.resume(); response.on("end", () => resolve(response.statusCode ?? 0));
              });
              probe.on("error", reject); probe.end();
            });
            return goto(url, options);
          };
          return page;
        };
      },
    });
    expect(deniedStatus).toBe(403);
    expect(privateHits).toBe(0);
    expect(calls).toEqual(["https://93.184.216.34/fixture", "about:blank", "http://93.184.216.34/fixture"]);
    expect(result.readyReached).toBe(true);
    expect(result.warnings.some(warning => warning.includes("was blocked"))).toBe(true);
    expect(result.warnings.filter(warning => warning.includes("Retrying once using HTTP"))).toHaveLength(1);
  } finally { launch.mockRestore(); await privateServer.stop(true); }
}, 15_000);

test("an unrelated reset failure cannot issue the HTTP retry", async () => {
  const calls: string[] = [];
  await expect(capturePage(parseConfig({ url: "93.184.216.34/fixture", device: "desktop", analyzer: "heuristic",
    durationMs: 1000, intervalMs: 100, topN: 3, ready: { type: "timeout" } }), join(directory, "failed-reset"), undefined, {
    setupContext: async context => {
      const newPage = context.newPage.bind(context);
      context.newPage = async () => {
        const page = await newPage();
        page.goto = async url => {
          calls.push(url);
          if (url === "about:blank") throw new Error("goto: net::ERR_ABORTED");
          throw new Error(`goto: net::ERR_CONNECTION_REFUSED at ${url}`);
        };
        return page;
      };
    },
  })).rejects.toThrow("ERR_ABORTED");
  expect(calls).toEqual(["https://93.184.216.34/fixture", "about:blank"]);
}, 15_000);
