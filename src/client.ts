import { redactSecrets } from './redact.js';

export interface ClientConfig {
  baseUrl: string;
  token: string;
  tenant: string;
  fetchImpl?: typeof fetch;
}

export class LiveWikiApiError extends Error {
  readonly status: number;

  constructor(status: number, body: string) {
    super(`LiveWiki ${status}: ${body}`);
    this.name = 'LiveWikiApiError';
    this.status = status;
  }
}

const MAX_ERROR_BODY = 400;
const MAX_RESPONSE_BYTES = 2_000_000;

export class LiveWikiClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private cfg: ClientConfig) {
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const url = apiUrl(this.cfg.baseUrl, path);

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        ...init,
        redirect: 'error',
        signal: init?.signal ?? AbortSignal.timeout(30_000),
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(init?.headers as Record<string, string> | undefined),
          Authorization: `Bearer ${this.cfg.token}`,
        },
      });
    } catch {
      // Never surface the underlying message: undici includes the request URL.
      throw new LiveWikiApiError(0, 'Network error');
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new LiveWikiApiError(res.status, 'Redirects are not followed');
    }

    const lengthHeader = res.headers.get('content-length');
    if (lengthHeader && Number(lengthHeader) > MAX_RESPONSE_BYTES) {
      await res.body?.cancel().catch(() => undefined);
      throw new LiveWikiApiError(res.status, 'Response too large');
    }

    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new LiveWikiApiError(res.status, 'Response too large');
    }
    if (!res.ok) {
      throw new LiveWikiApiError(res.status, redactSecrets(text).slice(0, MAX_ERROR_BODY));
    }

    let json: unknown;
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      throw new LiveWikiApiError(res.status, 'Response was not JSON');
    }
    if (json && typeof json === 'object' && 'data' in (json as Record<string, unknown>)) {
      return (json as { data: T }).data;
    }
    return json as T;
  }

  searchKeyword(q: string, wikiSlugs: string[] | undefined, limit = 10) {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    if (wikiSlugs && wikiSlugs.length > 0) qs.set('wikiSlugs', wikiSlugs.join(','));
    return this.call<
      Array<{
        id: string;
        title: string;
        slug: string;
        wikiId: string;
        headline: string;
        rank: number;
      }>
    >(`/api/v1/tenants/${encodeURIComponent(this.cfg.tenant)}/search?${qs}`);
  }

  searchSemantic(q: string, wikiSlugs: string[] | undefined, limit = 10) {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    if (wikiSlugs && wikiSlugs.length > 0) qs.set('wikiSlugs', wikiSlugs.join(','));
    return this.call<
      Array<{
        id: string;
        title: string;
        slug: string;
        wikiId: string;
        excerpt: string;
        sectionPath: string | null;
        relevance: number;
      }>
    >(`/api/v1/tenants/${encodeURIComponent(this.cfg.tenant)}/search/semantic?${qs}`);
  }

  ask(question: string, wikiSlugs: string[] | undefined) {
    const body: Record<string, unknown> = { question };
    if (wikiSlugs && wikiSlugs.length > 0) body.wikiSlugs = wikiSlugs;
    return this.call<{
      answer: string;
      sources: Array<{
        pageId: string;
        pageTitle: string;
        sectionPath: string | null;
        relevance: number;
      }>;
    }>(`/api/v1/tenants/${encodeURIComponent(this.cfg.tenant)}/ai/ask`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  listWikis() {
    return this.call<Array<{ id: string; slug: string; name: string; description?: string }>>(
      `/api/v1/tenants/${encodeURIComponent(this.cfg.tenant)}/wikis`,
    );
  }

  listPages(wikiSlug: string) {
    return this.call<Array<{ id: string; slug: string; title: string; tags?: string[] }>>(
      `/api/v1/tenants/${encodeURIComponent(this.cfg.tenant)}/wikis/${encodeURIComponent(wikiSlug)}/pages`,
    );
  }

  getPage(wikiSlug: string, pageSlug: string) {
    return this.call<{
      id: string;
      title: string;
      slug: string;
      content: string;
      tags: string[];
      updatedAt: string;
      lastEditedAt: string | null;
    }>(
      `/api/v1/tenants/${encodeURIComponent(this.cfg.tenant)}/wikis/${encodeURIComponent(wikiSlug)}/pages/${encodeURIComponent(pageSlug)}`,
    );
  }
}

export function apiUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const href = `${base}${path}`;
  let baseParsed: URL;
  let url: URL;
  try {
    baseParsed = new URL(base);
    url = new URL(href);
  } catch {
    throw new LiveWikiApiError(0, 'API URL is invalid');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new LiveWikiApiError(0, 'API URL must be http or https');
  }
  if (url.username || url.password || url.origin !== baseParsed.origin) {
    throw new LiveWikiApiError(0, 'API URL is invalid');
  }
  return href;
}
