import { expect, test } from "bun:test";
import { chromium } from "playwright";
import homepage from "../web/index.html";
import { defaultConfig, parseConfig } from "../src/config";
import type { AuditPair } from "../src/types";

test("canonical input preserves inferred transport for repeat and reopened runs until an explicit edit", async () => {
  const submissions: {url: string}[] = [], pairs = new Map<string, AuditPair>();
  let holdResponse: Promise<void> | undefined;
  const server = Bun.serve({hostname:"127.0.0.1",port:0,development:false,routes:{"/":homepage},async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/config") return Response.json({jevConfigured:false,defaults:{...defaultConfig(),analyzer:"heuristic"}});
    if (path === "/api/audit-pairs" && request.method === "POST") {
      const input = await request.json() as {url:string}; submissions.push(input);
      const config = parseConfig(input), id = `url-${submissions.length}`, createdAt = new Date().toISOString();
      const child = (device: "desktop" | "mobile") => ({id:`${id}-${device}`,createdAt,config:{...config,device},status:"failed" as const,progress:"Fixture",error:"Fixture stops before capture",annotations:[]});
      const pair: AuditPair = {id,createdAt,audits:{desktop:child("desktop"),mobile:child("mobile")}};
      pairs.set(id,pair); await holdResponse; return Response.json(pair,{status:202});
    }
    if (path.startsWith("/api/audit-pairs/")) return Response.json(pairs.get(path.split("/").at(-1)!));
    return new Response("Not found",{status:404});
  }});
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage(), errors: string[] = [];
    page.on("pageerror",error=>errors.push(error.message));
    await page.goto(server.url.href);
    await page.waitForFunction(()=>document.querySelector<HTMLSelectElement>("#analyzer")?.value === "heuristic");
    const url = page.locator("#url"), button = page.locator("#analyze");
    const submit = async () => { const response=page.waitForResponse(response=>response.url().endsWith("/api/audit-pairs")&&response.request().method()==="POST");await button.click();await response;await page.waitForFunction(()=>!document.querySelector<HTMLButtonElement>("#analyze")?.disabled); };
    await url.fill("example.org:443/app?q=1#route"); await submit();
    expect(await url.inputValue()).toBe("https://example.org/app?q=1#route");
    await submit();
    expect(submissions.map(input=>input.url)).toEqual(["example.org:443/app?q=1#route","example.org:443/app?q=1#route"]);
    expect(pairs.get("url-2")!.audits.desktop.config.httpFallbackUrl).toBe("http://example.org:443/app?q=1#route");
    await page.reload();
    await page.waitForFunction(()=>document.querySelector<HTMLInputElement>("#url")?.value === "https://example.org/app?q=1#route");
    await submit();
    expect(submissions[2].url).toBe("//example.org:443/app?q=1#route");
    expect(pairs.get("url-3")!.audits.desktop.config.httpFallbackUrl).toBe("http://example.org:443/app?q=1#route");
    // An actual input event explicitly chooses HTTPS, even if the visible text
    // is unchanged from the canonical URL displayed by the previous result.
    await url.fill("https://example.org/app?q=1#route"); await url.dispatchEvent("input"); await submit();
    expect(submissions[3].url).toBe("https://example.org/app?q=1#route");
    expect(pairs.get("url-4")!.audits.desktop.config.httpFallbackUrl).toBeUndefined();
    await url.fill("example.org:443/app?q=1#route"); await submit();
    let release!: () => void; holdResponse = new Promise<void>(resolve=>{release=resolve;});
    const pending = submit();
    for (let i=0; i<100 && submissions.length<6; i++) await Bun.sleep(5);
    expect(submissions).toHaveLength(6);
    await url.dispatchEvent("input"); release(); await pending; holdResponse = undefined;
    await submit();
    expect(submissions[6].url).toBe("https://example.org/app?q=1#route");
    expect(pairs.get("url-7")!.audits.desktop.config.httpFallbackUrl).toBeUndefined();
    expect(errors).toEqual([]);
  } finally { await browser.close(); await server.stop(true); }
}, 20_000);
