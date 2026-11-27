import assert from "node:assert/strict";
import { test } from "bun:test";
import { chromium, devices } from "playwright-core";
import { captureBundleSchema, pageScale, saliencyFrameSchema, viewportSchema } from "@pivoi/contracts";
import { coreMath } from "@pivoi/core-math";
import { computedStyles, decodeDom } from "../../packages/02-driver-cdp/src/dom.ts";

const viewport = viewportSchema.parse({ width: 1440, height: 900 });

test("MOB-1 a page without a meta viewport grounds the right-hand HUD in the scaled mobile screenshot", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage(devices["Pixel 7"]);
    await page.setContent('<button id="hud" style="position:absolute;left:700px;top:100px">HUD</button>');
    const session = await page.context().newCDPSession(page);
    const { frameTree } = await session.send("Page.getFrameTree");
    const { cssVisualViewport } = await session.send("Page.getLayoutMetrics");
    const snapshot = await session.send("DOMSnapshot.captureSnapshot", { computedStyles });
    const scale = pageScale(cssVisualViewport.scale);
    assert.ok(scale < 0.5 && scale > 0.4);
    const hud = decodeDom(snapshot, frameTree.frame.id, viewportSchema.parse(page.viewportSize()), scale)
      .find(node => node.selector === "#hud");
    assert.ok(hud && Math.abs(hud.rect.x - 700 * scale) < 1);
  } finally { await browser.close(); }
});
async function observe(html: string) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport });
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: route.request().url().includes("third.test")
          ? "<p>Other origin</p>"
          : "<style>body{margin:0}svg,img{display:block}</style>" + html,
      }),
    );
    await page.goto("https://first.test/");
    const session = await page.context().newCDPSession(page);
    const { frameTree } = await session.send("Page.getFrameTree");
    const snapshot = await session.send("DOMSnapshot.captureSnapshot", { computedStyles });
    const nodes = decodeDom(snapshot, frameTree.frame.id, viewport);
    const bundle = captureBundleSchema.parse({
      url: "https://first.test",
      viewport,
      events: [],
      durationMs: 1,
      ttiMs: 1,
      endedBy: "QUIET",
      degradations: [],
      frames: [
        {
          id: 1,
          timestampMs: 1,
          png: "AA==",
          staleDom: false,
          dom: { id: 1, timestampMs: 1, skewMs: 0, nodes },
        },
      ],
    });
    const sense = saliencyFrameSchema.parse({
      frameId: 1,
      map: { columns: 1, rows: 1, values: [1] },
      staticPeak: 1,
      motionPeak: 0,
      motionPoint: null,
      change: 0,
      entropy: 0,
      anomalies: [],
    });
    return { nodes, candidates: coreMath.ground(bundle, sense) };
  } finally {
    await browser.close();
  }
}
test("GROUND-1 visible labels omit hidden DOM and stylesheet syntax, accessible names take precedence", async () => {
  const { nodes } = await observe(
    '<button id="go">Go<style>.x{display:none;--var:red}</style><script type="application/json">"script"</script><noscript>fallback</noscript><template>template</template><span aria-hidden="true">secret</span><i style="display:none">hide</i><i style="visibility:hidden">ghost</i></button><button title="Search the site">Icon</button><button aria-label=".malformed{display:none}">Visible</button>',
  );
  assert.equal(nodes.find((n) => n.selector === "#go")?.label, "Go");
  assert.ok(nodes.some((n) => n.label === "Search the site"));
  assert.ok(nodes.every((n) => !/\{\s*display\s*:|--var|secret|ghost/u.test(n.label)));
});
test("GROUND-2 character spans and paragraph fragments aggregate at their rendered semantic owner", async () => {
  const { nodes, candidates } = await observe(
    '<h1 id="headline"><span><span>Soft</span><span>ware</span></span> <span>still</span> matters</h1><p id="sentence">Read <span>the</span> <strong>whole</strong> paragraph.</p>',
  );
  assert.equal(nodes.find((n) => n.selector === "#headline")?.label, "Software still matters");
  assert.equal(nodes.find((n) => n.selector === "#sentence")?.label, "Read the whole paragraph.");
  assert.ok(!candidates.some((n) => ["Soft", "ware", "the", "still", "whole"].includes(n.label)));
});
test("GROUND-3 interactive and card units win over child media, clipped viewport slivers are removed", async () => {
  const { candidates } = await observe(
    '<button id="buy" aria-label="Buy" style="width:150px;height:90px"><svg id="glyph" width="34" height="32" aria-label="Cart"></svg></button><a id="news" href="/news" style="display:block;width:400px;height:150px"><img id="thumb" alt="News photo" width="180" height="72"><h2>News today</h2></a><a id="edge" style="position:absolute;bottom:-32px;height:40px;width:500px" href="#">Bottom strip</a>',
  );
  assert.ok(candidates.some((n) => n.selector === "#buy") && candidates.some((n) => n.selector === "#news"));
  assert.ok(!candidates.some((n) => ["#glyph", "#thumb", "#edge"].includes(n.selector ?? "")));
});
test("GROUND-4 generic media labels are unique, full-size cross-origin frames are marked", async () => {
  const result = await observe(
    '<video id="intro" aria-label="video region" width="160" height="100"></video><video id="demo" aria-label="video region" width="160" height="100"></video>',
  );
  const media = result.candidates.filter((n) => ["#intro", "#demo"].includes(n.selector ?? ""));
  assert.equal(media.length, 2);
  assert.equal(new Set(media.map((n) => n.label)).size, 2);
  const frame = await observe(
    '<iframe id="consent" title="Privacy preferences" style="width:100vw;height:100vh;border:0" src="https://third.test/consent"></iframe>',
  );
  assert.ok(
    frame.candidates.some((n) => n.selector === "#consent" && "isOpaqueOverlay" in n && n.isOpaqueOverlay),
  );
});
test("GROUND-5 the corpus quarantines challenge and stale screen-space transitions and records blank starts", async () => {
  const { loadCorpus } = await import("../golden-eval/corpus.ts");
  const rows = await loadCorpus();
  assert.ok(
    !rows.some((r) =>
      r.state.candidates.some((c) => /reference id:|redirect to your|please wait\.{2}/iu.test(c.label)),
    ),
  );
  assert.ok(
    !rows.some(
      (r) => "domSkewMs" in r.provenance && Number(r.provenance.domSkewMs) > 50 && r.candidates.length <= 1,
    ),
  );
  assert.ok(rows.every((s) => "beforeIsBlank" in s && typeof s.beforeIsBlank === "boolean"));
  assert.ok(rows.some((s) => "beforeIsBlank" in s && s.beforeIsBlank));
});

test("GROUND-6 CSS-spaced words and media-only controls keep the label and bounds of their semantic container", async () => {
  const { nodes, candidates } = await observe(
    '<h1 id="title"><span>Soft</span><span>ware</span><span style="margin-left:.4em">still</span><br>matters</h1><a id="read" href="/news" style="display:block;width:200px;height:90px"><img id="thumbnail" alt="Read the story" width="120" height="65"></a><button id="gear"><svg width="30" height="30"><title>Settings</title></svg></button>',
  );
  assert.equal(nodes.find((n) => n.selector === "#title")?.label, "Software still matters");
  assert.equal(candidates.find((n) => n.selector === "#read")?.label, "Read the story");
  assert.equal(candidates.find((n) => n.selector === "#gear")?.label, "Settings");
  assert.ok(!candidates.some((n) => n.selector === "#thumbnail"));
});

test("GROUND-7 quality flags distinguish measured skew, an ordinary single DOM focus, and challenge text", async () => {
  const { qualityFlags } = await import("@pivoi/core-math");
  const { candidateFocusSchema, timestampMs, cssSelector } = await import("@pivoi/contracts");
  const spot = candidateFocusSchema.parse({
    frameId: 1,
    selector: null,
    label: "Visual focus",
    role: "other",
    rect: { x: 0, y: 0, width: 30, height: 30 },
    point: { x: 15, y: 15 },
    saliency: 1,
    motion: 0,
    interactive: false,
    pendingHydration: false,
  });
  assert.deepEqual(qualityFlags([], false, timestampMs(51), [spot]), ["single-candidate-fallback"]);
  assert.deepEqual(qualityFlags([], false, timestampMs(50), [spot]), []);
  assert.deepEqual(qualityFlags([], true, timestampMs(49), [spot]), []);
  assert.deepEqual(
    qualityFlags([], false, timestampMs(160), [{ ...spot, selector: cssSelector("#consent") }]),
    [],
  );
  assert.deepEqual(
    qualityFlags(
      ["Please wait...", "Reference ID: XY975301", "We will redirect to your requested page"],
      false,
      timestampMs(18),
      [spot],
    ),
    ["bot-challenge"],
  );
  const { readFile } = await import("node:fs/promises");
  const quarantined = (await readFile(new URL("../golden-eval/quarantine.jsonl", import.meta.url), "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.ok(quarantined.some((s) => s.qualityFlags.includes("bot-challenge")));
  assert.ok(
    quarantined.some(
      (s) => s.provenance.domSkewMs > 50 && s.qualityFlags.includes("single-candidate-fallback"),
    ),
  );
});

test("GROUND-8 inherited iframe origins and clipped covers below 80 percent are not opaque overlays", async () => {
  const inherited = await observe(
    '<iframe id="local" src="about:blank" title="Local panel" style="width:100vw;height:100vh;border:0"></iframe>',
  );
  assert.ok(!inherited.nodes.some((n) => n.isOpaqueOverlay));
  const clipping = await observe(
    '<iframe id="partial" src="https://third.test/panel" title="Partial panel" style="position:absolute;left:21vw;top:0;width:100vw;height:100vh;border:0"></iframe>',
  );
  assert.ok(!clipping.nodes.some((n) => n.isOpaqueOverlay));
  const edge = await observe(
    '<iframe id="cover" src="https://third.test/panel" title="Privacy controls" style="position:absolute;left:20vw;top:0;width:100vw;height:100vh;border:0"></iframe>',
  );
  assert.ok(edge.candidates.some((c) => c.selector === "#cover" && c.isOpaqueOverlay));
});

test("GROUND-9 anonymous images use source names and broken image notices do not become focus candidates", async () => {
  const { nodes, candidates } = await observe(
    '<img src="/Wikipedia-logo-v2.svg" width="200" height="200"><img id="broken" alt="image unavailable" width="400" height="250"><img id="unnamed" alt="image" src="/A1B7B17267448C65F4954558058_91495096_3C4D4.jpg" width="100" height="100"><h1>Read the article</h1>',
  );
  assert.ok(nodes.some((n) => n.label === "Wikipedia logo v2"));
  assert.equal(nodes.find((n) => n.selector === "#unnamed")?.label, "Image on first.test");
  assert.ok(!candidates.some((n) => n.selector === "#broken"));
});

test("GROUND-10 aria-hidden admits only individually visible hero media in [3%, 80%) of the viewport", async () => {
  const { nodes } = await observe(`
    <style>.media{position:absolute;top:0;left:0;width:30vw;height:10vh}</style>
    <canvas class="media" id="canvas" aria-hidden="true"></canvas>
    <div aria-hidden="true">
      <svg class="media" id="svg" style="opacity:.3"><text id="internal">decoration</text></svg>
      <video class="media" id="video"></video><img class="media" id="image" alt="Hero art">
      <img class="media" id="sliver" style="left:99vw"><canvas class="media" id="backdrop" style="width:100vw;height:80vh"></canvas>
      <svg id="icon" width="24" height="24"></svg><h1 id="hidden-text">decoration</h1>
      <div style="opacity:0"><canvas class="media" id="transparent"></canvas></div>
      <svg class="media" id="invisible" style="visibility:hidden"></svg>
      <div hidden><img class="media" id="hidden"></div><video class="media" id="undisplayed" style="display:none"></video>
    </div>`);
  const selectors = nodes.map(n => n.selector as string);
  for (const id of ["canvas", "svg", "video", "image"]) {
    assert.ok(nodes.some(n => n.selector === "#" + id && n.role === "image"), id);
  }
  for (const id of ["internal", "icon", "sliver", "backdrop", "transparent", "invisible", "hidden", "undisplayed", "hidden-text"]) {
    assert.ok(!selectors.includes("#" + id), id);
  }
  assert.ok(nodes.every(n => !n.label.includes("decoration")));
});

test("GROUND-11 inline image data never supplies a filename label; explicit names still win", async () => {
  const uri = "DATA:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const { nodes } = await observe(`<img id="inline" width="100" height="100" src=" ${uri}">
    <img id="named" width="100" height="100" src="${uri}" alt="Product preview">`);
  assert.equal(nodes.find(n => n.selector === "#inline")?.label, "Image on first.test");
  assert.equal(nodes.find(n => n.selector === "#named")?.label, "Product preview");
});

test("GROUND-12 opaque mixed-case CMS image IDs fall back to host labels while readable CamelCase filenames stay", async () => {
  const { nodes } = await observe(`
    <img id="framer" width="200" height="120" src="https://framerusercontent.com/images/wuRlyRYOF7073swU8lZMxYwTso.png?width=4000">
    <img id="readable" width="200" height="120" src="https://first.test/assets/ProductPreview2026.png">
  `);
  assert.equal(nodes.find(n => n.selector === "#framer")?.label, "Image on first.test");
  assert.equal(nodes.find(n => n.selector === "#readable")?.label, "ProductPreview2026");
});

test("GROUND-13 visible embedded media iframes ground as non-overlay images while tiny or blank frames stay excluded", async () => {
  const { nodes, candidates } = await observe(`
    <iframe id="hero-video" title="Video player" src="https://third.test/player" style="position:absolute;left:360px;top:120px;width:580px;height:600px;border:0"></iframe>
    <iframe id="untitled-embed" src="https://third.test/demo" style="position:absolute;left:40px;top:120px;width:280px;height:220px;border:0"></iframe>
    <iframe id="pixel-beacon" title="Tracker" src="https://third.test/beacon" style="width:20px;height:20px;border:0"></iframe>
    <iframe id="blank-box" title="Blank" src="about:blank" style="position:absolute;left:980px;top:120px;width:300px;height:300px;border:0"></iframe>
  `);
  const video = candidates.find(c => c.selector === "#hero-video");
  assert.ok(video && video.role === "image" && video.label === "Video player" && !video.isOpaqueOverlay);
  const untitled = candidates.find(c => c.selector === "#untitled-embed");
  assert.ok(untitled && untitled.role === "image" && untitled.label === "Embedded frame" && !untitled.isOpaqueOverlay);
  assert.ok(!candidates.some(c => ["#pixel-beacon", "#blank-box"].includes(c.selector ?? "")));
  assert.ok(!nodes.some(n => n.selector === "#hero-video" && n.isOpaqueOverlay));
});

test("GROUND-14 opaque CDN transform filenames fall back to host labels and framework-generated IDs fall back to role labels", async () => {
  const { nodes } = await observe(`
    <img id="cf-img" width="400" height="240" src="https://first.test/cdn-cgi/imagedelivery/abc/def/f=auto,fit=scale-down,metadata=none,width=2560">
    <img id="tr-img" width="400" height="240" src="https://first.test/assets/w_1200,q=80">
    <button id="base-ui-_R_tfpt9j6l5a_" style="width:48px;height:48px"></button>
    <button id="radix-:r1:" style="width:48px;height:48px"></button>
    <button id="menu-toggle" style="width:48px;height:48px"></button>
  `);
  assert.equal(nodes.find((n) => n.selector === "#cf-img")?.label, "Image on first.test");
  assert.equal(nodes.find((n) => n.selector === "#tr-img")?.label, "Image on first.test");
  assert.equal(nodes.find((n) => n.selector === "#base-ui-_R_tfpt9j6l5a_")?.label, "button");
  assert.equal(nodes.find((n) => n.selector.includes("radix-"))?.label, "button");
  assert.equal(nodes.find((n) => n.selector === "#menu-toggle")?.label, "menu-toggle");
});
