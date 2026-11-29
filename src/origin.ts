export interface OriginCheck {
  ok: boolean;
  /** Normalized origin to reflect in CORS, when the request sent a valid Origin. */
  corsOrigin?: string;
}

function normalizeAllowed(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * DNS-rebinding check from the Streamable HTTP spec.
 * A missing Origin is allowed (non-browser MCP clients). A present Origin must
 * match the allowlist. An empty allowlist rejects every present Origin.
 */
export function checkOrigin(
  originHeader: string | string[] | undefined,
  allowedOrigins: readonly string[],
): OriginCheck {
  if (Array.isArray(originHeader)) return { ok: false };
  if (originHeader === undefined) return { ok: true };

  const raw = originHeader.trim();
  if (raw === '') return { ok: true };
  if (raw === 'null' || /[\r\n,]/.test(raw)) return { ok: false };

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false };
  if (url.username || url.password) return { ok: false };
  // Origin must not carry a path other than "/" (URL.origin drops it, but
  // reject explicit paths so a weird header cannot be reflected).
  if (url.pathname !== '/' || url.search || url.hash) return { ok: false };

  const origin = url.origin;
  const allow = new Set(
    allowedOrigins.map(normalizeAllowed).filter((item): item is string => item !== null),
  );
  if (!allow.has(origin)) return { ok: false };
  return { ok: true, corsOrigin: origin };
}

/**
 * Optional Host allowlist. When the list is empty, any Host is accepted
 * (local tests, and Origin remains the DNS-rebinding control). Header
 * injection characters are always rejected.
 */
export function checkHost(
  hostHeader: string | string[] | undefined,
  allowedHosts: readonly string[],
): boolean {
  if (Array.isArray(hostHeader)) return false;
  if (hostHeader !== undefined && /[\r\n]/.test(hostHeader)) return false;
  if (allowedHosts.length === 0) return true;
  if (!hostHeader) return false;
  const host = hostHeader.trim().toLowerCase();
  return allowedHosts.some((entry) => entry.trim().toLowerCase() === host);
}
