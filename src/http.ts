import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  apiErrorVerdict,
  OPEN_METHODS,
  parseBearer,
  verifyAccessToken,
  wwwAuthenticate,
  type TokenVerdict,
} from './auth.js';
import { LiveWikiApiError, LiveWikiClient } from './client.js';
import type { HttpConfig } from './config.js';
import {
  errorBody,
  parseMessage,
  RPC_INTERNAL_ERROR,
  RPC_INVALID_PARAMS,
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
  RPC_PARSE_ERROR,
  RPC_SERVER_ERROR,
  type JsonRpcId,
} from './jsonrpc.js';
import { checkHost, checkOrigin } from './origin.js';
import { clientAddress, TokenBucketLimiter, type RateLimitDecision } from './rate-limit.js';
import { executeTool, isSlug, listTools, TOOLS } from './tools.js';
import { SERVER_INSTRUCTIONS, SERVER_NAME, SERVER_VERSION } from './version.js';

const MAX_BODY_BYTES = 1_048_576;
const PROTOCOL_VERSION = /^\d{4}-\d{2}-\d{2}$/;
const PREFERRED_PROTOCOL = '2025-11-25';
const SECRET_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'api_key',
  'apikey',
  'key',
  'authorization',
  'auth',
]);
const KNOWN_TOOLS = new Set(TOOLS.map((tool) => tool.name));
const ALLOW_HEADERS = [
  'Authorization',
  'Content-Type',
  'Accept',
  'MCP-Protocol-Version',
  'Mcp-Session-Id',
  'X-LiveWiki-Tenant',
  'Last-Event-ID',
].join(', ');

export interface HttpServerOptions extends HttpConfig {
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  now?: () => number;
}

export interface RunningHttpServer {
  url: string;
  port: number;
  close: () => Promise<void>;
}

interface ServerContext extends HttpServerOptions {
  limiter: TokenBucketLimiter;
  log: (message: string) => void;
}

/**
 * Stateless Streamable HTTP MCP endpoint.
 *
 * initialize, notifications/initialized, ping, and tools/list are public and
 * static: they never call the LiveWiki API. Every other method needs a bearer
 * token. Tokens are sent only to the configured API URL and are never logged
 * or copied into responses.
 */
export async function startHttpServer(options: HttpServerOptions): Promise<RunningHttpServer> {
  const ctx: ServerContext = {
    ...options,
    limiter: new TokenBucketLimiter(options.rateLimitBurst, options.rateLimitRps, options.now),
    log: options.log ?? ((line) => console.error(line)),
  };

  const server = createServer((req, res) => {
    void onRequest(req, res, ctx).catch((err) => {
      const statusCode = statusFrom(err);
      ctx.log(`livewiki-mcp: http ${statusCode} error`);
      if (res.headersSent) {
        res.end();
        return;
      }
      if (statusCode === 413) {
        writeJson(res, 413, errorBody(undefined, RPC_INVALID_REQUEST, 'Payload too large'));
        return;
      }
      writeJson(res, 500, errorBody(undefined, RPC_INTERNAL_ERROR, 'Internal error'));
    });
  });
  server.requestTimeout = 90_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 64;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => resolve());
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port;
  ctx.log(`livewiki-mcp: streamable http listening on ${options.host}:${port}${options.path}`);
  if (!options.baseUrl) {
    ctx.log('livewiki-mcp: http mode has no LIVEWIKI_API_URL; tools/call will fail until it is set');
  }

  return {
    url: `http://${options.host}:${port}${options.path}`,
    port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function onRequest(req: IncomingMessage, res: ServerResponse, ctx: ServerContext): Promise<void> {
  const origin = checkOrigin(req.headers.origin, ctx.allowedOrigins);
  if (!origin.ok || !checkHost(req.headers.host, ctx.allowedHosts)) {
    ctx.log('livewiki-mcp: http 403 origin');
    writeJson(res, 403, errorBody(undefined, RPC_INVALID_REQUEST, 'Forbidden origin'), {
      corsOrigin: undefined,
    });
    return;
  }
  const corsOrigin = origin.corsOrigin;

  const url = requestUrl(req.url);
  const ip = clientAddress(req.socket.remoteAddress, req.headers['x-forwarded-for'], ctx.trustProxy);

  if (queryCarriesCredential(url.searchParams)) {
    const gate = gatePublic(ctx, ip);
    if (!gate.ok) {
      writeRateLimit(res, undefined, gate.retryAfter, corsOrigin);
      return;
    }
    ctx.log('livewiki-mcp: http 400 query');
    writeJson(res, 400, errorBody(undefined, RPC_INVALID_REQUEST, 'Send credentials in the Authorization header'), {
      corsOrigin,
    });
    return;
  }

  if (url.pathname !== ctx.path) {
    const gate = gatePublic(ctx, ip);
    if (!gate.ok) {
      writeRateLimit(res, undefined, gate.retryAfter, corsOrigin);
      return;
    }
    ctx.log('livewiki-mcp: http 404');
    writeJson(res, 404, errorBody(undefined, RPC_INVALID_REQUEST, 'Not found'), { corsOrigin });
    return;
  }

  if (req.method === 'OPTIONS') {
    const gate = gatePublic(ctx, ip);
    if (!gate.ok) {
      writeRateLimit(res, undefined, gate.retryAfter, corsOrigin);
      return;
    }
    writeEmpty(res, 204, corsOrigin, {
      'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': ALLOW_HEADERS,
      'Access-Control-Max-Age': '600',
    });
    return;
  }

  if (req.method === 'GET' || req.method === 'DELETE' || req.method !== 'POST') {
    const gate = gatePublic(ctx, ip);
    if (!gate.ok) {
      writeRateLimit(res, undefined, gate.retryAfter, corsOrigin);
      return;
    }
    ctx.log(`livewiki-mcp: http 405 ${req.method ?? 'unknown'}`);
    writeEmpty(res, 405, corsOrigin, { Allow: 'POST, GET, DELETE, OPTIONS' });
    return;
  }

  if (!isJsonContentType(headerString(req.headers['content-type']))) {
    ctx.log('livewiki-mcp: http 415');
    writeJson(res, 415, errorBody(undefined, RPC_INVALID_REQUEST, 'Content-Type must be application/json'), {
      corsOrigin,
    });
    return;
  }
  if (!acceptsJson(headerString(req.headers.accept))) {
    ctx.log('livewiki-mcp: http 406');
    writeJson(res, 406, errorBody(undefined, RPC_INVALID_REQUEST, 'Accept must include application/json or text/event-stream'), {
      corsOrigin,
    });
    return;
  }

  const protocol = readProtocol(req.headers['mcp-protocol-version']);
  if (!protocol.ok) {
    ctx.log('livewiki-mcp: http 400 protocol');
    writeJson(res, 400, errorBody(undefined, RPC_INVALID_REQUEST, 'Unsupported MCP-Protocol-Version'), {
      corsOrigin,
    });
    return;
  }

  const raw = await readBody(req);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw.length === 0 ? '' : raw.toString('utf8')) as unknown;
  } catch {
    ctx.log('livewiki-mcp: http 400 parse');
    writeJson(res, 400, errorBody(undefined, RPC_PARSE_ERROR, 'Parse error'), { corsOrigin });
    return;
  }

  const message = parseMessage(parsedJson);
  if (message.kind === 'invalid') {
    ctx.log('livewiki-mcp: http 400 invalid');
    writeJson(res, 400, errorBody(message.id, RPC_INVALID_REQUEST, 'Invalid request'), { corsOrigin });
    return;
  }

  if (message.kind === 'response') {
    await protectedAccepted(req, res, ctx, ip, corsOrigin, undefined);
    return;
  }

  const method = message.method;
  const id = message.kind === 'request' ? message.id : undefined;
  const open = isOpen(message.kind, method);

  if (open) {
    const gate = gatePublic(ctx, ip);
    if (!gate.ok) {
      writeRateLimit(res, id, gate.retryAfter, corsOrigin);
      return;
    }
    if (message.kind === 'notification') {
      ctx.log('livewiki-mcp: http 202 notification');
      writeEmpty(res, 202, corsOrigin);
      return;
    }
    const version = negotiate(protocol.version, message.params);
    if (method === 'initialize') {
      ctx.log('livewiki-mcp: http 200 initialize');
      writeJson(res, 200, { jsonrpc: '2.0', id, result: initializeResult(version) }, {
        corsOrigin,
        protocol: version,
      });
      return;
    }
    if (method === 'ping') {
      ctx.log('livewiki-mcp: http 200 ping');
      writeJson(res, 200, { jsonrpc: '2.0', id, result: {} }, { corsOrigin, protocol: version });
      return;
    }
    if (method === 'tools/list') {
      const cursor =
        message.params && typeof message.params === 'object'
          ? (message.params as { cursor?: unknown }).cursor
          : undefined;
      if (cursor !== undefined) {
        ctx.log('livewiki-mcp: http 200 tools/list');
        writeJson(res, 200, errorBody(id, RPC_INVALID_PARAMS, 'Unknown cursor'), {
          corsOrigin,
          protocol: version,
        });
        return;
      }
      ctx.log('livewiki-mcp: http 200 tools/list');
      writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools: listTools() } }, {
        corsOrigin,
        protocol: version,
      });
      return;
    }
  }

  await dispatchProtected(req, res, ctx, ip, corsOrigin, protocol.version, message);
}

function isOpen(kind: 'request' | 'notification', method: string): boolean {
  if (!OPEN_METHODS.has(method)) return false;
  if (kind === 'notification') return method === 'notifications/initialized' || method === 'ping';
  return method === 'initialize' || method === 'ping' || method === 'tools/list';
}

async function dispatchProtected(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ServerContext,
  ip: string,
  corsOrigin: string | undefined,
  protocol: string | undefined,
  message: { kind: 'request' | 'notification'; method: string; id?: JsonRpcId; params?: unknown },
): Promise<void> {
  const bearer = parseBearer(req.headers.authorization);
  if (bearer.kind !== 'ok') {
    denyUnauthenticated(res, ctx, ip, message.kind === 'request' ? message.id : undefined, corsOrigin, bearer.kind !== 'absent');
    return;
  }

  if (message.kind === 'notification') {
    const verdict = await verifyAccessToken(ctx.baseUrl ?? '', bearer.token, ctx.fetchImpl ?? fetch);
    if (verdict !== 'valid') {
      denyVerdict(res, ctx, ip, undefined, corsOrigin, verdict, true);
      return;
    }
    ctx.log('livewiki-mcp: http 202 notification');
    writeEmpty(res, 202, corsOrigin);
    return;
  }

  const id = message.id ?? null;
  if (message.method === 'tools/call') {
    await callTool(req, res, ctx, ip, corsOrigin, protocol, id, bearer.token, message.params);
    return;
  }

  const verdict = await verifyAccessToken(ctx.baseUrl ?? '', bearer.token, ctx.fetchImpl ?? fetch);
  if (verdict !== 'valid') {
    denyVerdict(res, ctx, ip, id, corsOrigin, verdict, true);
    return;
  }

  const version = protocol ?? '2025-03-26';
  if (message.method === 'resources/list') {
    ctx.log('livewiki-mcp: http 200 resources/list');
    writeJson(res, 200, { jsonrpc: '2.0', id, result: { resources: [] } }, { corsOrigin, protocol: version });
    return;
  }
  if (message.method === 'resources/templates/list') {
    ctx.log('livewiki-mcp: http 200 resources/templates/list');
    writeJson(res, 200, { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }, { corsOrigin, protocol: version });
    return;
  }
  if (message.method === 'prompts/list') {
    ctx.log('livewiki-mcp: http 200 prompts/list');
    writeJson(res, 200, { jsonrpc: '2.0', id, result: { prompts: [] } }, { corsOrigin, protocol: version });
    return;
  }
  if (message.method === 'logging/setLevel') {
    ctx.log('livewiki-mcp: http 200 logging/setLevel');
    writeJson(res, 200, { jsonrpc: '2.0', id, result: {} }, { corsOrigin, protocol: version });
    return;
  }

  ctx.log('livewiki-mcp: http 200 method');
  writeJson(res, 200, errorBody(id, RPC_METHOD_NOT_FOUND, 'Method not found'), { corsOrigin, protocol: version });
}

async function protectedAccepted(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ServerContext,
  ip: string,
  corsOrigin: string | undefined,
  id: JsonRpcId | undefined,
): Promise<void> {
  const bearer = parseBearer(req.headers.authorization);
  if (bearer.kind !== 'ok') {
    denyUnauthenticated(res, ctx, ip, id, corsOrigin, bearer.kind !== 'absent');
    return;
  }
  const verdict = await verifyAccessToken(ctx.baseUrl ?? '', bearer.token, ctx.fetchImpl ?? fetch);
  if (verdict !== 'valid') {
    denyVerdict(res, ctx, ip, id, corsOrigin, verdict, true);
    return;
  }
  ctx.log('livewiki-mcp: http 202 response');
  writeEmpty(res, 202, corsOrigin);
}

async function callTool(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ServerContext,
  ip: string,
  corsOrigin: string | undefined,
  protocol: string | undefined,
  id: JsonRpcId,
  token: string,
  params: unknown,
): Promise<void> {
  const version = protocol ?? '2025-03-26';
  const call = readToolCall(params);
  if (!call.ok) {
    ctx.log('livewiki-mcp: http 400 tools/call');
    writeJson(res, 400, errorBody(id, RPC_INVALID_PARAMS, call.message), { corsOrigin, protocol: version });
    return;
  }

  const header = req.headers['x-livewiki-tenant'];
  if (Array.isArray(header)) {
    ctx.log('livewiki-mcp: http 400 tools/call');
    writeJson(res, 400, errorBody(id, RPC_INVALID_PARAMS, 'X-LiveWiki-Tenant must be a single value.'), {
      corsOrigin,
      protocol: version,
    });
    return;
  }
  const tenant = resolveTenant(header, ctx.defaultTenant);
  if (!tenant.ok) {
    ctx.log('livewiki-mcp: http 400 tools/call');
    writeJson(res, 400, errorBody(id, RPC_INVALID_PARAMS, tenant.message), { corsOrigin, protocol: version });
    return;
  }
  if (!ctx.baseUrl) {
    ctx.log('livewiki-mcp: http 503 tools/call');
    writeJson(res, 503, errorBody(id, RPC_SERVER_ERROR, 'LiveWiki API URL is not configured'), {
      corsOrigin,
      protocol: version,
    });
    return;
  }

  const client = new LiveWikiClient({
    baseUrl: ctx.baseUrl,
    token,
    tenant: tenant.value,
    fetchImpl: ctx.fetchImpl,
  });

  try {
    const result = await executeTool(client, call.name, call.args);
    const loggedName = KNOWN_TOOLS.has(call.name) ? call.name : 'unknown';
    ctx.log(`livewiki-mcp: http 200 tools/call ${loggedName}`);
    writeJson(res, 200, { jsonrpc: '2.0', id, result }, { corsOrigin, protocol: version });
  } catch (err) {
    const verdict = apiErrorVerdict(err);
    if (verdict === 'invalid' || verdict === 'forbidden') {
      denyVerdict(res, ctx, ip, id, corsOrigin, verdict, true);
      return;
    }
    const message = err instanceof LiveWikiApiError ? err.message : 'LiveWiki error';
    ctx.log('livewiki-mcp: http 200 tools/call error');
    writeJson(
      res,
      200,
      {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: `LiveWiki error: ${message}` }], isError: true },
      },
      { corsOrigin, protocol: version },
    );
  }
}

function resolveTenant(
  header: string | undefined,
  fallback: string | undefined,
): { ok: true; value: string } | { ok: false; message: string } {
  const raw = header !== undefined ? header : fallback;
  if (raw === undefined || raw.trim() === '') {
    return { ok: false, message: 'X-LiveWiki-Tenant header is required.' };
  }
  const tenant = raw.trim();
  if (!isSlug(tenant)) return { ok: false, message: 'X-LiveWiki-Tenant must be a slug.' };
  return { ok: true, value: tenant };
}

function readToolCall(
  params: unknown,
): { ok: true; name: string; args: Record<string, unknown> } | { ok: false; message: string } {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { ok: false, message: 'Invalid params.' };
  }
  const record = params as { name?: unknown; arguments?: unknown };
  if (typeof record.name !== 'string' || !/^[a-z0-9_]{1,64}$/.test(record.name)) {
    return { ok: false, message: 'Invalid tool name.' };
  }
  if (record.arguments === undefined) {
    return { ok: true, name: record.name, args: {} };
  }
  if (!record.arguments || typeof record.arguments !== 'object' || Array.isArray(record.arguments)) {
    return { ok: false, message: 'Invalid arguments.' };
  }
  return { ok: true, name: record.name, args: record.arguments as Record<string, unknown> };
}

function denyUnauthenticated(
  res: ServerResponse,
  ctx: ServerContext,
  ip: string,
  id: JsonRpcId | undefined,
  corsOrigin: string | undefined,
  presentedToken: boolean,
): void {
  const gate = gatePublic(ctx, ip);
  if (!gate.ok) {
    writeRateLimit(res, id, gate.retryAfter, corsOrigin);
    return;
  }
  ctx.log('livewiki-mcp: http 401');
  writeJson(res, 401, errorBody(id, RPC_INVALID_REQUEST, 'Unauthorized', { httpStatus: 401 }), {
    corsOrigin,
    extra: { 'WWW-Authenticate': wwwAuthenticate(401, presentedToken) },
  });
}

function denyVerdict(
  res: ServerResponse,
  ctx: ServerContext,
  ip: string,
  id: JsonRpcId | undefined,
  corsOrigin: string | undefined,
  verdict: TokenVerdict,
  presentedToken: boolean,
): void {
  if (verdict === 'unavailable') {
    ctx.log('livewiki-mcp: http 503');
    writeJson(res, 503, errorBody(id, RPC_SERVER_ERROR, 'LiveWiki API is unavailable'), { corsOrigin });
    return;
  }
  const gate = gatePublic(ctx, ip);
  if (!gate.ok) {
    writeRateLimit(res, id, gate.retryAfter, corsOrigin);
    return;
  }
  if (verdict === 'forbidden') {
    ctx.log('livewiki-mcp: http 403');
    writeJson(res, 403, errorBody(id, RPC_INVALID_REQUEST, 'Forbidden', { httpStatus: 403 }), {
      corsOrigin,
      extra: { 'WWW-Authenticate': wwwAuthenticate(403, presentedToken) },
    });
    return;
  }
  ctx.log('livewiki-mcp: http 401');
  writeJson(res, 401, errorBody(id, RPC_INVALID_REQUEST, 'Unauthorized', { httpStatus: 401 }), {
    corsOrigin,
    extra: { 'WWW-Authenticate': wwwAuthenticate(401, presentedToken) },
  });
}

function gatePublic(ctx: ServerContext, ip: string): RateLimitDecision {
  return ctx.limiter.take(ip);
}

function initializeResult(protocolVersion: string) {
  return {
    protocolVersion,
    capabilities: { tools: { listChanged: false } },
    serverInfo: {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      title: 'LiveWiki',
      websiteUrl: 'https://livewiki.foor.tech',
    },
    instructions: SERVER_INSTRUCTIONS,
  };
}

function negotiate(header: string | undefined, params: unknown): string {
  const requested =
    params && typeof params === 'object'
      ? (params as { protocolVersion?: unknown }).protocolVersion
      : undefined;
  if (typeof requested === 'string' && PROTOCOL_VERSION.test(requested)) return requested;
  if (header && PROTOCOL_VERSION.test(header)) return header;
  return PREFERRED_PROTOCOL;
}

function readProtocol(value: string | string[] | undefined): { ok: true; version?: string } | { ok: false } {
  if (value === undefined) return { ok: true };
  if (Array.isArray(value)) return { ok: false };
  const version = value.trim();
  if (!PROTOCOL_VERSION.test(version)) return { ok: false };
  return { ok: true, version };
}

function requestUrl(raw: string | undefined): URL {
  try {
    return new URL(raw && raw.length > 0 ? raw : '/', 'http://127.0.0.1');
  } catch {
    return new URL('/', 'http://127.0.0.1');
  }
}

function queryCarriesCredential(params: URLSearchParams): boolean {
  for (const [key, value] of params) {
    if (SECRET_QUERY_KEYS.has(key.toLowerCase())) return true;
    if (/^lw_[A-Za-z0-9]/i.test(value)) return true;
    if (/^Bearer\s+\S/i.test(value)) return true;
    if (/^eyJ[A-Za-z0-9_-]{10,}\./.test(value)) return true;
  }
  return false;
}

function isJsonContentType(value: string | undefined): boolean {
  if (!value) return false;
  return value.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

function acceptsJson(value: string | undefined): boolean {
  if (!value) return true;
  const types = value.split(',').map((part) => part.split(';')[0]?.trim().toLowerCase());
  return types.includes('application/json') || types.includes('text/event-stream') || types.includes('*/*');
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return undefined;
  return value;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      req.destroy();
      throw Object.assign(new Error('payload'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function statusFrom(err: unknown): number {
  if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: unknown }).statusCode === 413) {
    return 413;
  }
  return 500;
}

interface WriteOptions {
  corsOrigin?: string;
  protocol?: string;
  extra?: Record<string, string>;
}

function writeJson(res: ServerResponse, status: number, body: unknown, options: WriteOptions = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, baseHeaders(options, { 'Content-Type': 'application/json; charset=utf-8' }));
  res.end(payload);
}

function writeEmpty(res: ServerResponse, status: number, corsOrigin: string | undefined, extra?: Record<string, string>): void {
  res.writeHead(status, baseHeaders({ corsOrigin, extra }));
  res.end();
}

function writeRateLimit(
  res: ServerResponse,
  id: JsonRpcId | undefined,
  retryAfter: number,
  corsOrigin: string | undefined,
): void {
  writeJson(res, 429, errorBody(id, RPC_SERVER_ERROR, 'Too many requests'), {
    corsOrigin,
    extra: { 'Retry-After': String(retryAfter) },
  });
}

function baseHeaders(options: WriteOptions, extraContent?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    ...extraContent,
    ...options.extra,
  };
  if (options.protocol) headers['MCP-Protocol-Version'] = options.protocol;
  if (options.corsOrigin) {
    headers['Access-Control-Allow-Origin'] = options.corsOrigin;
    headers.Vary = 'Origin';
    headers['Access-Control-Expose-Headers'] = 'WWW-Authenticate, MCP-Protocol-Version, Retry-After';
  }
  return headers;
}
