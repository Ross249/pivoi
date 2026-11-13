import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export function isPublicAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(ip) === 4) {
    const [a, b, c] = ip.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 2))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113));
  }
  if (isIP(ip) !== 6) return false;
  // Only global-unicast IPv6; exclude documentation, transition and reserved blocks.
  const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const [first, second] = canonical.split(":");
  return /^[23]/.test(canonical) && !/^(2002:|3fff:|2001:db8:)/.test(canonical) &&
    !(first === "2001" && Number.parseInt(second || "0", 16) < 0x200);
}

export function parsePublicUrl(input: string): URL {
  let url: URL;
  try { url = new URL(input); } catch { throw new Error("Enter a valid http:// or https:// URL."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Only HTTP(S) URLs without embedded credentials are supported.");
  }
  if (url.port && !["80", "443"].includes(url.port)) throw new Error("Only public HTTP(S) ports 80 and 443 are supported.");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || host === "localhost" || /\.(localhost|local|internal|home|lan)$/.test(host) ||
      (isIP(host) !== 0 && !isPublicAddress(host))) {
    throw new Error("Only public internet websites can be analyzed.");
  }
  url.hash = "";
  return url;
}

export async function resolvePublicTarget(input: string): Promise<{ url: URL; address: string }> {
  const url = parsePublicUrl(input);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const records = isIP(host) ? [{ address: host }] : await Promise.race([
    lookup(host, { all: true, verbatim: true }),
    Bun.sleep(5000).then(() => { throw new Error("Website DNS lookup timed out."); }),
  ]);
  if (process.env.VAI_TRUST_FAKE_IP_DNS === "1" && !isIP(host) && records.length && records.every(record => /^198\.(18|19)\./.test(record.address))) {
    // Explicit compatibility with local proxy fake-IP DNS. Validate the real public
    // destination independently; raw benchmark/private IP URLs never reach here.
    await verifyPublicDns(host);
    return { url, address: records[0].address };
  }
  if (!records.length || records.some(record => !isPublicAddress(record.address))) {
    throw new Error("Website resolves to a private or reserved network address.");
  }
  return { url, address: records[0].address };
}

export async function assertPublicUrl(input: string): Promise<URL> {
  return (await resolvePublicTarget(input)).url;
}

const dnsChecks = new Map<string, { expires: number; result: Promise<void> }>();
async function verifyPublicDns(host: string): Promise<void> {
  const existing = dnsChecks.get(host);
  if (existing && existing.expires > Date.now()) return existing.result;
  const result = (async () => {
    const responses = await Promise.all(["A", "AAAA"].map(async type => {
      const endpoint = new URL("https://cloudflare-dns.com/dns-query");
      endpoint.searchParams.set("name", host);
      endpoint.searchParams.set("type", type);
      const response = await fetch(endpoint, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(5000), redirect: "error" });
      if (!response.ok) throw new Error("Public DNS verification failed for proxy DNS.");
      const data = await response.json() as { Status?: number; Answer?: { type: number; data: string }[] };
      if (data.Status !== 0) throw new Error("Website has no verified public DNS record.");
      return (data.Answer ?? []).filter(answer => answer.type === 1 || answer.type === 28).map(answer => answer.data);
    }));
    const addresses = responses.flat();
    if (!addresses.length || addresses.some(address => !isPublicAddress(address))) throw new Error("Proxy DNS destination is not a public internet address.");
  })();
  if (dnsChecks.size >= 500) dnsChecks.clear();
  dnsChecks.set(host, { expires: Date.now() + 30_000, result });
  try { await result; } catch (error) { dnsChecks.delete(host); throw error; }
}
