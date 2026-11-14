import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface TargetPolicy {
  network?: "public" | "local";
  /** Trusted server-owned ports, never accepted from an audit request body. */
  blockedLoopbackPorts?: readonly number[];
}
export interface ResolvedTarget { url: URL; address: string; addresses: string[] }

function normalizedAddress(address: string): string {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(ip) !== 6) return ip;
  const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(canonical);
  if (!mapped) return canonical;
  const upper = Number.parseInt(mapped[1], 16), lower = Number.parseInt(mapped[2], 16);
  return `${upper >> 8}.${upper & 255}.${lower >> 8}.${lower & 255}`;
}

export function isLoopbackAddress(address: string): boolean {
  const ip = normalizedAddress(address);
  return ip === "::1" || (isIP(ip) === 4 && ip.startsWith("127."));
}

export function isLocalAddress(address: string): boolean {
  const ip = normalizedAddress(address);
  if (isLoopbackAddress(ip)) return true;
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return isIP(ip) === 6 && /^f[cd]/.test(ip);
}

const portOf = (url: URL) => Number(url.port) || (url.protocol === "https:" ? 443 : 80);
function assertNotBlocked(url: URL, policy: TargetPolicy, addresses: string[] = []): void {
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const loopbackTarget = host === "localhost" || host.endsWith(".localhost") || isLoopbackAddress(host) || addresses.some(isLoopbackAddress);
  if (loopbackTarget && policy.blockedLoopbackPorts?.includes(portOf(url))) {
    throw new Error("The audit server itself cannot be used as a capture target.");
  }
}

/** Accept normal pasted domains without dropping SPA route fragments. */
const hasWebsiteScheme = (text: string) => /^[a-z][a-z\d+.-]*:\/\//i.test(text) || /^(file|data|javascript|mailto|blob|about):/i.test(text);
export function normalizeWebsiteUrl(input: string): URL {
  const text = input.trim();
  if (!text) throw new Error("Enter a website URL.");
  try {
    if (hasWebsiteScheme(text)) return new URL(text);
    const url = new URL(text.startsWith("//") ? `https:${text}` : `https://${text}`);
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    // Inspect the parsed host, not prefixes such as localhost.example.com.
    if (!text.startsWith("//") && (host === "localhost" || host.endsWith(".localhost") || isLocalAddress(host))) return new URL(`http://${text}`);
    return url;
  }
  catch { throw new Error("Enter a valid HTTP(S) website URL or domain."); }
}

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

export function parseTargetUrl(input: string, policy: TargetPolicy = {}): URL {
  const url = normalizeWebsiteUrl(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Only HTTP(S) URLs without embedded credentials are supported.");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const allowLocal = policy.network === "local";
  if (!host || (!allowLocal && (host === "localhost" || /\.(localhost|local|internal|home|lan)$/.test(host))) ||
      (isIP(host) !== 0 && !isPublicAddress(host) && !(allowLocal && isLocalAddress(host)))) {
    throw new Error(allowLocal ? "Metadata, link-local, and reserved network addresses are not capture targets." : "Only public internet websites can be analyzed.");
  }
  assertNotBlocked(url, policy);
  return url;
}

export function parsePublicUrl(input: string): URL { return parseTargetUrl(input); }

/** Preserve the user's implicit transport choice before URL canonicalization
 * removes an explicitly written default port (for example example.com:443). */
export function parseWebsiteTarget(input: string, policy: TargetPolicy = {}): { url: URL; httpFallbackUrl?: string } {
  const url = parseTargetUrl(input, policy), text = input.trim();
  const inferredHttps = url.protocol === "https:" && !hasWebsiteScheme(text);
  const httpFallbackUrl = inferredHttps ? parseTargetUrl(text.startsWith("//") ? `http:${text}` : `http://${text}`, policy).href : undefined;
  return { url, ...(httpFallbackUrl ? { httpFallbackUrl } : {}) };
}

export async function resolveTarget(input: string, policy: TargetPolicy = {}): Promise<ResolvedTarget> {
  const url = parseTargetUrl(input, policy);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const records = isIP(host) ? [{ address: host }] : await Promise.race([
    lookup(host, { all: true, verbatim: true }),
    new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Website DNS lookup timed out.")), 5000); }),
  ]).finally(() => clearTimeout(timer));
  const addresses = [...new Set(records.map(record => record.address))];
  assertNotBlocked(url, policy, addresses);
  if (process.env.VAI_TRUST_FAKE_IP_DNS === "1" && !isIP(host) && records.length && records.every(record => /^198\.(18|19)\./.test(record.address))) {
    // Explicit compatibility with local proxy fake-IP DNS. Validate the real public
    // destination independently; raw benchmark/private IP URLs never reach here.
    await verifyPublicDns(host);
    return { url, address: addresses[0], addresses };
  }
  if (!records.length || records.some(record => !isPublicAddress(record.address) && !(policy.network === "local" && isLocalAddress(record.address)))) {
    throw new Error("Website resolves to a private or reserved network address.");
  }
  return { url, address: addresses[0], addresses };
}

export async function resolvePublicTarget(input: string): Promise<ResolvedTarget> { return resolveTarget(input); }

export async function assertTargetUrl(input: string, policy: TargetPolicy = {}): Promise<URL> {
  return (await resolveTarget(input, policy)).url;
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
