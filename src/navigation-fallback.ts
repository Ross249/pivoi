import { assertTargetUrl, parseTargetUrl, type TargetPolicy } from "./security";
import type { AuditConfig } from "./types";

export interface NavigationFailure {
  attemptedUrl: string;
  error: unknown;
  responseReceived: boolean;
  policyBlocked: boolean;
  /** Set only by the egress proxy after all approved IPs refuse/reset TCP. */
  failedTunnelOrigin?: string;
}

/** One same-target HTTP retry for an inferred HTTPS URL. HTTP responses,
 * certificate failures and ambiguous proxy/DNS/timeouts never trigger it. */
export function createHttpFallback(config: Pick<AuditConfig, "url" | "httpFallbackUrl">, policy: TargetPolicy = {},
  validate: typeof assertTargetUrl = assertTargetUrl): (failure: NavigationFailure) => Promise<URL | undefined> {
  let used = false;
  return async failure => {
    if (used || !config.httpFallbackUrl || failure.responseReceived || failure.policyBlocked) return;
    const initial = parseTargetUrl(config.url, policy);
    if (initial.protocol !== "https:" || failure.attemptedUrl !== initial.href) return;
    const message = failure.error instanceof Error ? failure.error.message : String(failure.error);
    // Match a browser error token, not arbitrary words in the URL or call log.
    const code = /^(?:(?:page\.)?goto:\s*)?net::(ERR_[A-Z_]+)(?:\s|$)/.exec(message)?.[1];
    const eligible = ["ERR_SSL_PROTOCOL_ERROR", "ERR_SSL_VERSION_OR_CIPHER_MISMATCH", "ERR_CONNECTION_REFUSED", "ERR_CONNECTION_RESET"].includes(code ?? "")
      || code === "ERR_TUNNEL_CONNECTION_FAILED" && failure.failedTunnelOrigin === initial.origin;
    if (!eligible) return;
    const candidate = parseTargetUrl(config.httpFallbackUrl, policy);
    const initialPort = Number(initial.port) || 443, candidatePort = Number(candidate.port) || 80;
    if (candidate.protocol !== "http:" || candidate.hostname !== initial.hostname || candidate.pathname !== initial.pathname
      || candidate.search !== initial.search || candidate.hash !== initial.hash
      || (candidatePort !== initialPort && !(initialPort === 443 && candidatePort === 80))) return;
    used = true;
    // Re-resolve and re-check the fallback port; capture still routes it through
    // the egress proxy, which independently validates and pins each connection.
    return validate(candidate.href, policy);
  };
}
