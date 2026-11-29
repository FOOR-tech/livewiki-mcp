import { apiUrl, LiveWikiApiError } from './client.js';

/** Methods a caller may invoke with no credential. Responses are static. */
export const OPEN_METHODS = new Set<string>([
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
]);

export type BearerParse =
  | { kind: 'absent' }
  | { kind: 'malformed' }
  | { kind: 'ok'; token: string };

const TOKEN_PATTERN = /^[A-Za-z0-9._~+/=_-]{8,8192}$/;

/**
 * Accept only a single Bearer credential. The token is returned to the
 * caller and must not be logged. Query-string credentials are rejected
 * earlier and never reach this parser.
 */
export function parseBearer(header: string | string[] | undefined): BearerParse {
  if (Array.isArray(header)) return { kind: 'malformed' };
  if (header === undefined || header.trim() === '') return { kind: 'absent' };
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) return { kind: 'malformed' };
  const token = match[1];
  if (!TOKEN_PATTERN.test(token)) return { kind: 'malformed' };
  return { kind: 'ok', token };
}

export function wwwAuthenticate(status: 401 | 403, presentedToken: boolean): string {
  if (status === 403) {
    return 'Bearer realm="livewiki-mcp", error="insufficient_scope"';
  }
  if (presentedToken) {
    return 'Bearer realm="livewiki-mcp", error="invalid_token"';
  }
  return 'Bearer realm="livewiki-mcp"';
}

export type TokenVerdict = 'valid' | 'invalid' | 'forbidden' | 'unavailable';

/**
 * Check a bearer token against the LiveWiki API without returning the body.
 * GET /api/v1/tenants is authenticated and lists the caller's workspaces;
 * the body is discarded so it cannot appear in an MCP response or a log line.
 */
export async function verifyAccessToken(
  baseUrl: string,
  token: string,
  fetchImpl: typeof fetch,
): Promise<TokenVerdict> {
  let endpoint: string;
  try {
    endpoint = apiUrl(baseUrl, '/api/v1/tenants');
  } catch {
    return 'unavailable';
  }

  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });
  } catch {
    return 'unavailable';
  }

  await discardBody(res);

  if (res.status === 401) return 'invalid';
  if (res.status === 403) return 'forbidden';
  if (res.ok) return 'valid';
  return 'unavailable';
}

async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // The status line is the only signal we keep.
  }
}

export function apiErrorVerdict(err: unknown): TokenVerdict | undefined {
  if (!(err instanceof LiveWikiApiError)) return undefined;
  if (err.status === 401) return 'invalid';
  if (err.status === 403) return 'forbidden';
  return undefined;
}
