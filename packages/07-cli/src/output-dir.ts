function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function formatLocalTimestamp(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

function sanitizeSegment(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^[.-]+|[.-]+$/gu, "");
}

function formatSiteSlug(url: string): string {
  if (!URL.canParse(url)) return "site";
  const parsed = new URL(url);
  const rawHost = parsed.hostname.toLowerCase().replace(/\.$/u, "");
  const normalizedHost =
    rawHost === "::1" || rawHost === "[::1]"
      ? "localhost"
      : /^www\.[^.]+\./u.test(rawHost)
        ? rawHost.slice(4)
        : rawHost;
  const hostSlug = sanitizeSegment(normalizedHost) || "site";
  const hostWithPort = parsed.port ? `${hostSlug}-${parsed.port}` : hostSlug;
  const pathParts = parsed.pathname
    .split("/")
    .map((part) => sanitizeSegment(part))
    .filter(Boolean)
    .slice(0, 3);
  if (!pathParts.length) return hostWithPort.slice(0, 64);
  const pathSlug = pathParts.join("-").slice(0, 32).replace(/-+$/u, "");
  const combined = pathSlug ? `${hostWithPort}-${pathSlug}` : hostWithPort;
  return combined.slice(0, 64).replace(/-+$/u, "") || "site";
}

/** Format a human-readable time-first output folder name for an audit run. */
export function formatRunFolderName(url: string, device: "both" | "desktop" | "mobile", now = new Date()): string {
  const stamp = formatLocalTimestamp(now);
  const site = formatSiteSlug(url);
  const suffix = device === "both" ? "" : `_${device}`;
  return `${stamp}_${site}${suffix}`;
}
