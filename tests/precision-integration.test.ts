import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { capturePage } from "../src/capture";
import { analyzeCapture } from "../src/analyzer";
import { intersectionOverUnion } from "../src/visual-diff";
import type { AuditConfig } from "../src/types";

test("actual desktop and mobile captures retain a 2px visual change through analysis", async () => {
  const parent = join(homedir(), "Downloads/lighthouse-vai-v2/test-temp");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "micro-site-"));
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return new Response(`<meta name="viewport" content="width=device-width,initial-scale=1"><title>Micro change fixture</title><style>body{margin:0;background:#fff}#dot{position:fixed;left:200px;top:300px;width:2px;height:2px;background:#fff}</style><div id="dot"></div><script>setTimeout(()=>document.querySelector('#dot').style.background='#000',450)</script>`, {headers:{"content-type":"text/html"}});
  } });
  try {
    for (const device of ["desktop", "mobile"] as const) {
      const config: AuditConfig = {url:site.url.href,device,network:"local",durationMs:1500,intervalMs:100,topN:3,analyzer:"heuristic",ready:{type:"timeout"}};
      const output = join(directory, device);
      const capture = await capturePage(config, output);
      const report = await analyzeCapture(capture, config, output);
      const target = {x:200,y:300,width:2,height:2};
      const changes = capture.frames.flatMap(frame => frame.changes ?? []);
      expect(changes.some(change => intersectionOverUnion(change.bbox, target) > 0.2 && change.bbox.width * change.bbox.height <= 16)).toBe(true);
      expect(capture.frames.every(frame => Array.isArray(frame.changes) && !!frame.diffResolution)).toBe(true);
      expect(report.analyzedFrames).toBeLessThanOrEqual(8);
      expect(capture.deviceProfile?.isMobile).toBe(device === "mobile");
    }
  } finally { site.stop(true); await rm(directory, {recursive:true,force:true}); }
}, 20_000);
