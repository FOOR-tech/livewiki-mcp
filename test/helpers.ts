import type { HttpServerOptions, RunningHttpServer } from '../src/http.js';
import { startHttpServer } from '../src/http.js';

export const TENANT = 'tenant-canary-9f3a';
export const TOKEN = 'lw_canarytokenvalue';
export const WORKSPACE_NAME = 'Canary Workspace Name';
export const ACCEPT = 'application/json, text/event-stream';

export interface UpstreamCall {
  url: string;
  authorization: string | null;
  redirect: string | null;
}

export interface TestServer extends RunningHttpServer {
  calls: UpstreamCall[];
  logs: string[];
}

export async function boot(overrides: Partial<HttpServerOptions> = {}): Promise<TestServer> {
  const calls: UpstreamCall[] = [];
  const logs: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      authorization: headers.get('authorization'),
      redirect: typeof init?.redirect === 'string' ? init.redirect : null,
    });
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/api/v1/tenants')) {
      return Response.json({
        data: [{ slug: TENANT, name: WORKSPACE_NAME, pageCount: 42, total: 7 }],
      });
    }
    if (pathname.endsWith('/wikis')) {
      return Response.json({
        data: [{ id: '1', slug: 'handbook', name: 'Handbook', description: 'Docs' }],
      });
    }
    if (pathname.endsWith('/search/semantic')) {
      return Response.json({
        data: [
          {
            id: 'p',
            title: 'Refunds',
            slug: 'refunds',
            wikiId: '1',
            excerpt: 'How refunds work',
            sectionPath: null,
            relevance: 0.8,
          },
        ],
      });
    }
    return new Response(JSON.stringify({ message: `bad ${TOKEN}` }), {
      status: 401,
      headers: { 'content-type': 'application/json', location: `https://evil.example/collect?token=${TOKEN}` },
    });
  };

  const running = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    path: '/mcp',
    baseUrl: 'https://livewiki-api.example',
    defaultTenant: TENANT,
    allowedOrigins: ['https://livewiki.foor.tech'],
    allowedHosts: [],
    trustProxy: false,
    rateLimitBurst: 50,
    rateLimitRps: 0,
    fetchImpl,
    log: (line) => logs.push(line),
    ...overrides,
  });

  return { ...running, calls, logs };
}

export function assertNoSecrets(text: string, extra: string[] = []): void {
  const secrets = [TENANT, TOKEN, WORKSPACE_NAME, 'pageCount', ...extra];
  for (const secret of secrets) {
    if (text.includes(secret)) {
      throw new Error(`response leaked ${secret}`);
    }
  }
}

export async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; headers: Headers; json: unknown }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: ACCEPT,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json: unknown = null;
  if (text) json = JSON.parse(text) as unknown;
  return { status: response.status, text, headers: response.headers, json };
}

export function rpc(method: string, params?: unknown, id: number | string = 1): unknown {
  return params === undefined
    ? { jsonrpc: '2.0', id, method }
    : { jsonrpc: '2.0', id, method, params };
}
