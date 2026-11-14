import { expect, test } from "bun:test";
import { parseConfig } from "../src/config";
import { createHttpFallback, type NavigationFailure } from "../src/navigation-fallback";

const config = () => parseConfig({ url: "8.8.8.8/app?q=1#/route", analyzer: "heuristic" });
const failure = (overrides: Partial<NavigationFailure> = {}): NavigationFailure => ({ attemptedUrl: config().url,
  error: new Error("page.goto: net::ERR_SSL_PROTOCOL_ERROR at https://8.8.8.8/app?q=1#/route"), responseReceived: false, policyBlocked: false, ...overrides });

test("inferred HTTPS can retry HTTP once with fresh destination-policy validation", async () => {
  const calls: unknown[] = [], policy = { network: "public" as const, blockedLoopbackPorts: [3000] };
  const fallback = createHttpFallback(config(), policy, async (url, received) => { calls.push([url, received]); return new URL(url); });
  expect((await fallback(failure()))?.href).toBe("http://8.8.8.8/app?q=1#/route");
  expect(await fallback(failure())).toBeUndefined();
  expect(calls).toEqual([["http://8.8.8.8/app?q=1#/route", policy]]);
  const port = parseConfig({ url: "8.8.8.8:443/#app", analyzer: "heuristic" });
  expect((await createHttpFallback(port)(failure({ attemptedUrl: port.url })))?.href).toBe("http://8.8.8.8:443/#app");
});

test("HTTP responses, redirects, explicit schemes and policy rejections cannot downgrade", async () => {
  for (const overrides of [{responseReceived: true}, {policyBlocked: true}, {attemptedUrl: "https://example.org/app"}, {attemptedUrl: "https://8.8.8.8/redirected"}]) {
    expect(await createHttpFallback(config())(failure(overrides))).toBeUndefined();
  }
  const explicit = parseConfig({ url: "https://8.8.8.8/app?q=1#/route", analyzer: "heuristic", httpFallbackUrl: "http://8.8.8.8/app?q=1#/route" });
  expect(await createHttpFallback(explicit)(failure())).toBeUndefined();
  const forbidden = createHttpFallback({url:"https://127.0.0.1/",httpFallbackUrl:"http://127.0.0.1/"},{network:"local",blockedLoopbackPorts:[80]});
  await expect(forbidden(failure({attemptedUrl:"https://127.0.0.1/"}))).rejects.toThrow("audit server");
  let calls = 0;
  const rebound = createHttpFallback(config(), {}, async () => { calls++; throw new Error("Website resolves to a private or reserved network address."); });
  await expect(rebound(failure())).rejects.toThrow("private or reserved");
  expect(await rebound(failure())).toBeUndefined(); expect(calls).toBe(1);
});

test("only actual narrow browser transport failures permit fallback", async () => {
  for (const code of ["ERR_SSL_PROTOCOL_ERROR", "ERR_SSL_VERSION_OR_CIPHER_MISMATCH", "ERR_CONNECTION_REFUSED", "ERR_CONNECTION_RESET"]) {
    for (const prefix of ["goto: ", "page.goto: ", ""]) expect((await createHttpFallback(config())(failure({error:new Error(`${prefix}net::${code} at https://8.8.8.8`)})))?.protocol).toBe("http:");
  }
  for (const prefix of ["goto: Timeout 1000ms exceeded.", "page.goto: Timeout 1000ms exceeded.", "page.goto: net::ERR_CERT_AUTHORITY_INVALID at", "page.goto: net::ERR_NAME_NOT_RESOLVED at", "page.goto: net::ERR_TIMED_OUT at", "page.goto: Target page, context or browser has been closed", "page.goto: net::ERR_BLOCKED_BY_CLIENT at", "HTTP 503 Service Unavailable", "Capture screenshot timeout"]) {
    const error = new Error(`${prefix} https://8.8.8.8/?fake=net::ERR_CONNECTION_RESET\nCall log: net::ERR_SSL_PROTOCOL_ERROR`);
    expect(await createHttpFallback(config())(failure({error}))).toBeUndefined();
  }
  const tunnel = failure({error:new Error("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://8.8.8.8")});
  expect(await createHttpFallback(config())(tunnel)).toBeUndefined();
  expect(await createHttpFallback(config())({...tunnel,failedTunnelOrigin:"https://example.org"})).toBeUndefined();
  expect((await createHttpFallback(config())({...tunnel,failedTunnelOrigin:"https://8.8.8.8"}))?.protocol).toBe("http:");
});

test("even trusted fallback metadata cannot change host, route or arbitrary port", async () => {
  for (const httpFallbackUrl of ["http://example.org/app?q=1#/route", "http://8.8.8.8/other", "http://8.8.8.8/app?q=2#/route", "http://8.8.8.8/app?q=1#other", "http://8.8.8.8:8080/app?q=1#/route"]) {
    expect(await createHttpFallback({...config(),httpFallbackUrl})(failure())).toBeUndefined();
  }
});
