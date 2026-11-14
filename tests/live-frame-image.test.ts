import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright";
import sharp from "sharp";
import { defaultConfig } from "../src/config";
import type { Audit, SampleFrame } from "../src/types";

test("live image and focus commit atomically, and stale image completions cannot change the selected frame", async () => {
  const parent = join(homedir(), "Downloads/lighthouse-mobile-continuity/test-temp");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "atomic-viewer-"));
  const png = await sharp({ create: { width: 100, height: 100, channels: 3, background: "#3289b5" } }).png().toBuffer();
  const html = await Bun.file(new URL("../web/index.html", import.meta.url)).text();
  const template = html.match(/<template id="report-template">([\s\S]*?)<\/template>/)?.[1];
  if (!template) throw Error("Inspector template missing");
  const entry = join(directory, "fixture.ts");
  await writeFile(entry, `import { createInspector } from ${JSON.stringify(fileURLToPath(new URL("../web/inspector.ts", import.meta.url)))};
    const root=document.querySelector('#panel');
    const messages=[], commits=[];
    const inspector=createInspector(root,'desktop',message=>messages.push(message));
    window.fixture={inspector,messages,commits,received:0};
    new MutationObserver(()=>{
      const image=root.querySelector('[data-role="frame-image"]');
      if(root.dataset.frameIndex===undefined||root.querySelector('[data-role="report-content"]').hidden)return;
      commits.push({index:root.dataset.frameIndex,src:image.getAttribute('src'),complete:image.complete,naturalWidth:image.naturalWidth,names:[...root.querySelectorAll('.label-name')].map(e=>e.textContent)});
    }).observe(root,{subtree:true,attributes:true,childList:true,characterData:true});
    const stream=new EventSource('/events');stream.onmessage=event=>{inspector.update(JSON.parse(event.data));window.fixture.received++;};`);
  const built = await Bun.build({ entrypoints: [entry], target: "browser" });
  if (!built.success) throw Error(built.logs.join("\n"));
  const script = await built.outputs[0].text();
  const now = Date.now();
  const frame = (index: number, revision = 0): SampleFrame => ({
    id: `f${index}`, timestampMs: index * 500, screenshot: `f${index}.png`, width: 100, height: 100,
    capturedAtEpochMs: now + index * 500, eventIds: [], regions: [],
    labels: [{ frameId: `f${index}`, regionId: `r${index}`, name: `Target ${index}.${revision}`, type: "dom",
      bbox: { x: index * 5 + revision, y: 10, width: 20, height: 20 }, score: 3, reason: "contrast", source: "jev" }],
    analysis: "analyzed", changes: [], visualChange: 0, diffResolution: { width: 100, height: 100 },
    liveAnalysis: { queuedAtEpochMs: now + index * 500, state: "pending" },
  });
  const makeAudit = (id: string, frames: SampleFrame[]): Audit => ({
    id, createdAt: new Date(now).toISOString(), config: { ...defaultConfig(), device: "desktop", url: "https://example.com" },
    status: "recording", progress: "Fixture recording", annotations: [],
    capture: { frames, events: [], finalUrl: "https://example.com", durationMs: 500, startedAtEpochMs: now,
      viewport: { width: 100, height: 100 }, readyReached: false, warnings: [] },
    report: { cls: 0, timelines: [], diagnostics: [], analyzedFrames: 1, model: "fixture", notes: [] },
  });
  let audit = makeAudit("atomic-old", [frame(0), frame(1)]), sequence = 0;
  const listeners = new Set<ReadableStreamDefaultController<Uint8Array>>(), encoder = new TextEncoder();
  const gates = new Map<string, { result: Promise<number>; release: (status?: number) => void; requests: number }>();
  const url = (id: string, index: number) => `/api/audits/${id}/frames/f${index}.png`;
  const hold = (index: number, id = audit.id) => {
    let resolve!: (status: number) => void;
    const gate = { result: new Promise<number>(value => { resolve = value; }), release: (status = 200) => resolve(status), requests: 0 };
    gates.set(url(id, index), gate); return gate;
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/") return new Response(`<main id="panel">${template}</main><script type="module" src="/fixture.js"></script>`, { headers: { "Content-Type": "text/html" } });
    if (path === "/fixture.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } });
    if (path === "/events") {
      let listener: ReadableStreamDefaultController<Uint8Array>;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { listener = controller; listeners.add(controller); controller.enqueue(encoder.encode(`data: ${JSON.stringify(audit)}\n\n`)); }, cancel() { listeners.delete(listener); } }), { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
    }
    if (path.includes("/frames/")) {
      const gate = gates.get(path); if (gate) gate.requests++;
      const status = gate ? await gate.result : 200;
      return new Response(status === 200 ? new Uint8Array(png) : "Image unavailable", { status, headers: { "Content-Type": status === 200 ? "image/png" : "text/plain", "Cache-Control": "no-store" } });
    }
    return new Response("Not found", { status: 404 });
  } });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage(), errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(String(server.url), { waitUntil: "domcontentloaded" });
    const panel = page.locator("#panel");
    const waitIndex = (index: number) => page.waitForFunction(index => document.querySelector("#panel")?.getAttribute("data-frame-index") === String(index), index);
    const seen = async () => {
      audit.report!.notes = [`Fixture event ${++sequence}`];
      for (const listener of listeners) listener.enqueue(encoder.encode(`data: ${JSON.stringify(audit)}\n\n`));
      await page.waitForFunction(sequence => (window as any).fixture.received >= sequence + 1, sequence);
    };
    const snapshot = () => panel.evaluate(root => { const image = root.querySelector<HTMLImageElement>('[data-role="frame-image"]')!; return { index: root.getAttribute("data-frame-index"), src: image.getAttribute("src"), complete: image.complete, names: [...root.querySelectorAll(".label-name")].map(e => e.textContent), x: (root.querySelector(".focus-box") as HTMLElement)?.style.left }; });
    // A cached independent decode plus two paint opportunities ensures the late
    // response was processed before asserting that it did not rewind the UI.
    const settleImage = async (src: string) => page.evaluate(async src => { const image = new Image(); image.src = src; await image.decode(); await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))); }, src);
    await waitIndex(1);
    const initial = await snapshot(); expect(initial.complete).toBe(true); expect(initial.names).toEqual(["Target 1.0"]);

    const second = hold(2); audit.capture!.frames.push(frame(2)); await seen();
    expect(await snapshot()).toEqual(initial);
    const third = hold(3); audit.capture!.frames.push(frame(3)); await seen();
    audit.capture!.frames[3] = frame(3, 2); await seen();
    expect(await snapshot()).toEqual(initial);
    third.release(); await waitIndex(3);
    expect((await snapshot()).names).toEqual(["Target 3.2"]); expect((await snapshot()).x).toBe("17%"); expect((await snapshot()).complete).toBe(true);
    second.release(); await settleImage(url(audit.id, 2));
    expect((await snapshot()).index).toBe("3"); expect((await snapshot()).names).toEqual(["Target 3.2"]);

    const fourth = hold(4); audit.capture!.frames.push(frame(4)); await seen();
    await panel.locator('.film-frame[data-index="1"]').click(); await waitIndex(1);
    fourth.release(); await settleImage(url(audit.id, 4)); expect((await snapshot()).index).toBe("1");
    await panel.locator('[data-role="follow-live"]').click(); await waitIndex(4);

    const fifth = hold(5); audit.capture!.frames.push(frame(5)); await seen();
    await page.evaluate(() => (window as any).fixture.inspector.setActive(false));
    fifth.release(); await settleImage(url(audit.id, 5)); expect((await snapshot()).index).toBe("4");
    expect(await panel.isHidden()).toBe(true);
    await page.evaluate(() => (window as any).fixture.inspector.setActive(true)); await waitIndex(5);

    const sixth = hold(6); audit.capture!.frames.push(frame(6)); await seen();
    await page.evaluate(() => (window as any).fixture.inspector.reset());
    sixth.release(); await settleImage(url(audit.id, 6)); expect((await snapshot()).index).toBeNull();
    expect(await panel.locator('[data-role="report-content"]').isHidden()).toBe(true);
    await seen(); await waitIndex(6);

    const oldId = audit.id, seventh = hold(7); audit.capture!.frames.push(frame(7)); await seen();
    audit = makeAudit("atomic-new", [frame(0)]); await seen(); await waitIndex(0);
    seventh.release(); await settleImage(url(oldId, 7));
    expect((await snapshot()).src).toBe(url(audit.id, 0)); expect((await snapshot()).index).toBe("0");
    const beforeFailure = await snapshot(), failed = hold(1); audit.capture!.frames.push(frame(1)); await seen(); failed.release(500);
    await page.waitForFunction(() => (window as any).fixture.messages.length > 0);
    expect(await snapshot()).toEqual(beforeFailure);
    const commits = await page.evaluate(() => (window as any).fixture.commits as { complete: boolean; naturalWidth: number; index: string; src: string }[]);
    expect(commits.length).toBeGreaterThan(5);
    expect(commits.every(commit => commit.complete && commit.naturalWidth === 100 && commit.src.endsWith(`/f${commit.index}.png`))).toBe(true);
    expect(commits.some(commit => commit.index === "2")).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    for (const gate of gates.values()) gate.release();
    await browser?.close(); await server.stop(true); await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
