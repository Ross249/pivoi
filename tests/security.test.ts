import { describe, expect, test } from "bun:test";
import { isPublicAddress, isLocalAddress, parsePublicUrl, parseTargetUrl, parseWebsiteTarget, resolveTarget } from "../src/security";
import { parseConfig } from "../src/config";

describe("public website boundary", () => {
  test("rejects private, reserved, encoded and alternate-protocol targets", () => {
    for (const url of ["http://127.0.0.1", "http://2130706433", "http://0x7f000001", "http://[::ffff:127.0.0.1]", "http://[::1]", "http://10.1.1.1", "http://169.254.169.254", "http://localhost.", "file:///etc/passwd", "https://user:pass@example.com", "https://example.com:65536"]) {
      expect(() => parsePublicUrl(url)).toThrow();
    }
    for (const address of ["192.168.2.4", "172.16.1.1", "100.64.1.1", "198.18.0.1", "203.0.113.4", "224.0.0.1", "fe80::1", "fc00::1", "2001:db8::1"]) expect(isPublicAddress(address)).toBe(false);
  });
  test("accepts general domains, valid ports, and SPA fragments", () => {
    expect(parsePublicUrl(" https://paper.design/#intro ").href).toBe("https://paper.design/#intro");
    expect(parsePublicUrl("example.org:8443/app#/route").href).toBe("https://example.org:8443/app#/route");
    expect(parsePublicUrl("//example.net/path").href).toBe("https://example.net/path");
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
    expect(isPublicAddress("2001:4860:4860::8888")).toBe(true);
  });
});

test("scheme-less input retains a bounded HTTP option without losing explicit ports or routes", () => {
  for (const [input, https, http] of [
    [" www.jimmieluo.com ", "https://www.jimmieluo.com/", "http://www.jimmieluo.com/"],
    ["example.org:8443/app?mode=1#/route", "https://example.org:8443/app?mode=1#/route", "http://example.org:8443/app?mode=1#/route"],
    ["example.org:443/app", "https://example.org/app", "http://example.org:443/app"],
    ["//example.org:443/#app", "https://example.org/#app", "http://example.org:443/#app"],
    ["[2606:4700:4700::1111]:8443/app", "https://[2606:4700:4700::1111]:8443/app", "http://[2606:4700:4700::1111]:8443/app"],
  ]) {
    const target = parseWebsiteTarget(input);
    expect(target.url.href).toBe(https); expect(target.httpFallbackUrl).toBe(http);
  }
  for (const url of ["https://example.org", "HTTPS://example.org:443/#app", "http://example.org:443/app"]) {
    expect(parseWebsiteTarget(url).httpFallbackUrl).toBeUndefined();
    expect(parseConfig({ url, analyzer: "heuristic", httpFallbackUrl: "http://attacker.example" }).httpFallbackUrl).toBeUndefined();
  }
  expect(parsePublicUrl("localhost.example.org/app").protocol).toBe("https:");
  expect(parsePublicUrl("127.example.org/app").protocol).toBe("https:");
  expect(parseWebsiteTarget("localhost:5173/#app", { network: "local" })).toEqual({ url: new URL("http://localhost:5173/#app") });
  for (const input of ["127.0.0.1:443", "//169.254.169.254/path", "example.com:65536", "user:pass@example.org"]) expect(() => parseWebsiteTarget(input)).toThrow();
});

test("local network is opt-in, excludes metadata, and blocks the API even through loopback aliases", async () => {
  for (const address of ["127.0.0.1", "10.2.3.4", "172.31.2.3", "192.168.1.8", "::1", "fd00::1", "::ffff:127.0.0.1"]) expect(isLocalAddress(address)).toBe(true);
  for (const address of ["169.254.169.254", "169.254.170.2", "100.100.100.200", "0.0.0.0", "224.0.0.1", "fe80::1", "198.18.0.1", "2001:db8::1"]) expect(isLocalAddress(address)).toBe(false);
  expect(parseTargetUrl("localhost:5173/#app", { network: "local" }).href).toBe("http://localhost:5173/#app");
  for (const url of ["http://169.254.169.254", "http://100.100.100.200", "http://[fe80::1]", "http://198.18.0.1"]) expect(() => parseTargetUrl(url, { network: "local" })).toThrow();
  for (const url of ["http://127.0.0.1:3210", "http://localhost:3210", "http://127.0.0.2:3210", "http://[::ffff:127.0.0.1]:3210", "http://[::1]:3210"]) {
    await expect(resolveTarget(url, { network: "local", blockedLoopbackPorts: [3210] })).rejects.toThrow("audit server");
  }
  expect((await resolveTarget("http://127.0.0.1:5173", { network: "local", blockedLoopbackPorts: [3210] })).address).toBe("127.0.0.1");
});

test("audit settings are bounded and unknown fields are discarded", () => {
  const config = parseConfig({url:"https://typesafe.ai", analyzer:"heuristic", extra:"discard me"});
  expect(config).not.toHaveProperty("extra");
  for (const bad of [{ durationMs: 0 }, { durationMs: 240001 }, { topN: 1.5 }, { intervalMs: 0 }, { network: "unsafe" }, { ready: { type: "window-flag", name: "x.y" } }]) {
    expect(() => parseConfig({ ...config, ...bad })).toThrow();
  }
  expect(parseConfig({ url: "localhost:5173/#route", network: "local", analyzer: "heuristic" }).url).toBe("http://localhost:5173/#route");
  expect(parseConfig({ ...config, durationMs: 240000 }).durationMs).toBe(240000);
});
