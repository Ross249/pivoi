import { describe, expect, test } from "bun:test";
import { isPublicAddress, parsePublicUrl } from "../src/security";
import { parseConfig } from "../src/config";

describe("public website boundary", () => {
  test("rejects private, reserved, encoded and alternate-protocol targets", () => {
    for (const url of ["http://127.0.0.1", "http://2130706433", "http://0x7f000001", "http://[::ffff:127.0.0.1]", "http://[::1]", "http://10.1.1.1", "http://169.254.169.254", "http://localhost.", "file:///etc/passwd", "https://user:pass@example.com", "https://example.com:3000"]) {
      expect(() => parsePublicUrl(url)).toThrow();
    }
    for (const address of ["192.168.2.4", "172.16.1.1", "100.64.1.1", "198.18.0.1", "203.0.113.4", "224.0.0.1", "fe80::1", "fc00::1", "2001:db8::1"]) expect(isPublicAddress(address)).toBe(false);
  });
  test("accepts normal public websites and removes fragments", () => {
    expect(parsePublicUrl("https://paper.design/#intro").href).toBe("https://paper.design/");
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
    expect(isPublicAddress("2001:4860:4860::8888")).toBe(true);
  });
});

test("audit settings are bounded and unknown fields are discarded", () => {
  const config = parseConfig({url:"https://typesafe.ai", analyzer:"heuristic", extra:"discard me"});
  expect(config).not.toHaveProperty("extra");
  for (const bad of [{ durationMs: 0 }, { durationMs: 100000 }, { topN: 1.5 }, { intervalMs: 0 }, { ready: { type: "window-flag", name: "x.y" } }]) {
    expect(() => parseConfig({ ...config, ...bad })).toThrow();
  }
});
