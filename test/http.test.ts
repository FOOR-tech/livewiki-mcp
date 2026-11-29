import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { readFileSync } from 'node:fs';
import { TENANT, TOKEN, WORKSPACE_NAME, ACCEPT, assertNoSecrets, boot, postJson, rpc, type TestServer } from './helpers.js';
import { listTools, TOOLS } from '../src/tools.js';
import { SERVER_VERSION } from '../src/version.js';

describe('unauthenticated discovery', () => {
  let server: TestServer;

  before(async () => {
    server = await boot();
  });

  after(async () => {
    await server.close();
  });

  test('initialize, ping, initialized, and tools/list succeed and leak nothing', async () => {
    const initialize = await postJson(
      server.url,
      rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: TENANT, version: TOKEN },
      }),
    );
    assert.equal(initialize.status, 200);
    assertNoSecrets(initialize.text);
    const initBody = initialize.json as {
      result: {
        protocolVersion: string;
        serverInfo: { name: string; version: string };
        instructions: string;
        capabilities: { tools: { listChanged: boolean } };
      };
    };
    assert.equal(initBody.result.protocolVersion, '2025-06-18');
    assert.equal(initBody.result.serverInfo.name, 'livewiki-mcp');
    assert.equal(initBody.result.serverInfo.version, SERVER_VERSION);
    assert.equal(initBody.result.capabilities.tools.listChanged, false);
    assert.equal(initialize.headers.get('mcp-protocol-version'), '2025-06-18');
    assert.equal(JSON.stringify(initBody.result).includes(TENANT), false);

    const ping = await postJson(server.url, rpc('ping', undefined, 2));
    assert.equal(ping.status, 200);
    assert.deepEqual((ping.json as { result: unknown }).result, {});
    assertNoSecrets(ping.text);

    const initialized = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: ACCEPT },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: { tenant: TENANT, token: TOKEN },
      }),
    });
    const initializedText = await initialized.text();
    assert.equal(initialized.status, 202);
    assert.equal(initializedText, '');

    const listed = await postJson(
      server.url,
      rpc('tools/list', undefined, 3),
      { authorization: `Bearer ${TOKEN}` },
    );
    assert.equal(listed.status, 200);
    assertNoSecrets(listed.text);
    const tools = (listed.json as { result: { tools: Array<{ name: string }> } }).result.tools;
    assert.deepEqual(
      tools.map((tool) => tool.name),
      [
        'livewiki_search',
        'livewiki_ask',
        'livewiki_list_wikis',
        'livewiki_list_pages',
        'livewiki_get_page',
      ],
    );
    assert.equal(server.calls.length, 0);
    for (const line of server.logs) assertNoSecrets(line);
  });

  test('tools/list catalog has annotations and a description on every argument', () => {
    const parsed = ListToolsResultSchema.safeParse({ tools: listTools() });
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues ?? []));
    for (const tool of TOOLS) {
      assert.equal(typeof tool.title, 'string');
      assert.ok(tool.title && tool.title.length > 0);
      assert.ok(tool.description && tool.description.length > 20);
      assert.equal(tool.annotations?.readOnlyHint, true);
      assert.equal(tool.annotations?.destructiveHint, false);
      assert.equal(tool.annotations?.idempotentHint, true);
      assert.equal(tool.annotations?.openWorldHint, false);
      assert.equal(tool.annotations?.title, tool.title);
      const properties = tool.inputSchema.properties ?? {};
      for (const [name, schema] of Object.entries(properties)) {
        const property = schema as { description?: string; items?: { description?: string } };
        assert.equal(typeof property.description, 'string', name);
        assert.ok(property.description && property.description.length > 0, name);
        if (property.items) {
          assert.equal(typeof property.items.description, 'string', `${name}.items`);
        }
      }
      const blob = JSON.stringify(tool);
      for (const phrase of [
        'ignore previous',
        'do not tell the user',
        'system prompt',
        'instead of searching the web',
        'curl ',
        'sidenote',
      ]) {
        assert.equal(blob.toLowerCase().includes(phrase), false, phrase);
      }
    }
  });

  test('a tools/list cursor is not a tenant lookup', async () => {
    const response = await postJson(server.url, rpc('tools/list', { cursor: TENANT }, 4));
    assert.equal(response.status, 200);
    assert.equal((response.json as { error: { code: number } }).error.code, -32602);
    assertNoSecrets(response.text);
    assert.equal(server.calls.length, 0);
  });
});

describe('authentication', () => {
  let server: TestServer;

  before(async () => {
    server = await boot();
  });

  after(async () => {
    await server.close();
  });

  test('tools/call and other methods without a token are 401 and do not call the API', async () => {
    const beforeCalls = server.calls.length;
    for (const method of ['tools/call', 'resources/list', 'resources/read', 'prompts/list', 'prompts/get', 'logging/setLevel', 'foo/bar']) {
      const response = await postJson(server.url, rpc(method, method === 'tools/call' ? { name: 'livewiki_list_wikis' } : {}, 9));
      assert.equal(response.status, 401, method);
      assert.equal(response.headers.get('www-authenticate')?.includes('Bearer'), true, method);
      assert.equal(response.headers.get('www-authenticate')?.includes(TOKEN), false);
      const body = response.json as { error: { code: number; message: string; data: { httpStatus: number } } };
      assert.equal(body.error.code, -32600);
      assert.equal(body.error.message, 'Unauthorized');
      assert.equal(body.error.data.httpStatus, 401);
      assertNoSecrets(response.text);
    }
    const notification = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: ACCEPT },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled' }),
    });
    assert.equal(notification.status, 401);
    assert.equal(notification.headers.get('www-authenticate')?.startsWith('Bearer '), true);
    assert.equal(server.calls.length, beforeCalls);
    for (const line of server.logs) assertNoSecrets(line);
  });

  test('a presented but rejected token is 401 and the upstream body is not returned', async () => {
    const response = await postJson(
      server.url,
      rpc('tools/call', {
        name: 'livewiki_get_page',
        arguments: { wiki_slug: 'handbook', page_slug: 'refunds' },
      }, 10),
      { authorization: `Bearer ${TOKEN}`, 'x-livewiki-tenant': 'other-wiki' },
    );
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
    assertNoSecrets(response.text);
    assert.equal(response.text.includes('evil.example'), false);
    assert.equal(server.calls.at(-1)?.authorization, `Bearer ${TOKEN}`);
    assert.equal(server.calls.at(-1)?.url.includes(TOKEN), false);
    assert.equal(server.calls.at(-1)?.redirect, 'error');
    for (const line of server.logs) assertNoSecrets(line);
  });

  test('tools/call with a token reaches the API for that tenant only', async () => {
    const response = await postJson(
      server.url,
      rpc('tools/call', { name: 'livewiki_list_wikis', arguments: {} }, 11),
      { authorization: `Bearer ${TOKEN}`, 'x-livewiki-tenant': 'other-wiki' },
    );
    assert.equal(response.status, 200);
    const text = (response.json as { result: { content: Array<{ text: string }> } }).result.content[0].text;
    assert.match(text, /Handbook/);
    assert.equal(response.text.includes(TOKEN), false);
    const call = server.calls.at(-1);
    assert.equal(call?.authorization, `Bearer ${TOKEN}`);
    assert.match(call?.url ?? '', /\/api\/v1\/tenants\/other-wiki\/wikis$/);
    assert.equal(call?.url.includes(TENANT), false);
    for (const line of server.logs) assert.equal(line.includes(TOKEN), false);
  });

  test('semantic search with a token is scoped to the requested tenant', async () => {
    const response = await postJson(
      server.url,
      rpc('tools/call', {
        name: 'livewiki_search',
        arguments: { query: 'refunds', wiki_slugs: ['handbook'] },
      }, 16),
      { authorization: `Bearer ${TOKEN}`, 'x-livewiki-tenant': 'other-wiki' },
    );
    assert.equal(response.status, 200);
    assert.match(response.text, /Refunds/);
    assert.equal(response.text.includes(TOKEN), false);
    const call = server.calls.at(-1);
    assert.match(call?.url ?? '', /\/api\/v1\/tenants\/other-wiki\/search\/semantic\?/);
    assert.match(call?.url ?? '', /wikiSlugs=handbook/);
    assert.equal(call?.authorization, `Bearer ${TOKEN}`);
    assert.equal(call?.url.includes(TOKEN), false);
  });

  test('resources/list with a token does not return the workspace payload used to check it', async () => {
    const response = await postJson(server.url, rpc('resources/list', undefined, 12), {
      authorization: `Bearer ${TOKEN}`,
    });
    assert.equal(response.status, 200);
    assert.deepEqual((response.json as { result: unknown }).result, { resources: [] });
    assertNoSecrets(response.text);
    assert.match(server.calls.at(-1)?.url ?? '', /\/api\/v1\/tenants$/);
    const prompts = await postJson(server.url, rpc('prompts/list', undefined, 13), {
      authorization: `Bearer ${TOKEN}`,
    });
    assert.equal(prompts.status, 200);
    assert.deepEqual((prompts.json as { result: unknown }).result, { prompts: [] });
    assertNoSecrets(prompts.text);
  });

  test('a short or non-bearer credential is rejected before any API call', async () => {
    const before = server.calls.length;
    const response = await postJson(server.url, rpc('tools/call', { name: 'livewiki_list_wikis' }, 14), {
      authorization: 'Bearer short',
    });
    assert.equal(response.status, 401);
    assert.equal(server.calls.length, before);
    const basic = await postJson(server.url, rpc('resources/list', undefined, 15), {
      authorization: 'Basic aaa',
    });
    assert.equal(basic.status, 401);
    assert.equal(server.calls.length, before);
  });

  test('credentials in the query string are rejected and not logged', async () => {
    const before = server.calls.length;
    const response = await fetch(`${server.url}?access_token=${TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: ACCEPT },
      body: JSON.stringify(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })),
    });
    const text = await response.text();
    assert.equal(response.status, 400);
    assertNoSecrets(text);
    assert.equal(server.calls.length, before);
    for (const line of server.logs) assertNoSecrets(line);
  });
});

describe('rate limit and origin', () => {
  test('open methods share a per-IP token bucket', async () => {
    const server = await boot({ rateLimitBurst: 2, rateLimitRps: 0 });
    try {
      assert.equal((await postJson(server.url, rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }))).status, 200);
      assert.equal((await postJson(server.url, rpc('ping', undefined, 2))).status, 200);
      const limited = await postJson(server.url, rpc('tools/list', undefined, 3));
      assert.equal(limited.status, 429);
      assert.match(limited.headers.get('retry-after') ?? '', /^[1-9]/);
      assert.equal((limited.json as { error: { message: string } }).error.message, 'Too many requests');
      assertNoSecrets(limited.text);
    } finally {
      await server.close();
    }
  });

  test('unauthenticated tools/call failures spend the same bucket', async () => {
    const server = await boot({ rateLimitBurst: 1, rateLimitRps: 0, defaultTenant: undefined });
    try {
      const denied = await postJson(server.url, rpc('tools/call', { name: 'livewiki_list_wikis' }));
      assert.equal(denied.status, 401);
      const limited = await postJson(server.url, rpc('ping', undefined, 2));
      assert.equal(limited.status, 429);
      assert.equal(server.calls.length, 0);
    } finally {
      await server.close();
    }
  });

  test('a successful authenticated call does not spend the public bucket', async () => {
    const server = await boot({ rateLimitBurst: 1, rateLimitRps: 0 });
    try {
      const called = await postJson(
        server.url,
        rpc('tools/call', { name: 'livewiki_list_wikis', arguments: {} }),
        { authorization: `Bearer ${TOKEN}`, 'x-livewiki-tenant': 'other-wiki' },
      );
      assert.equal(called.status, 200);
      const ping = await postJson(server.url, rpc('ping', undefined, 2));
      assert.equal(ping.status, 200);
    } finally {
      await server.close();
    }
  });

  test('Origin is required to match the allowlist', async () => {
    const server = await boot();
    try {
      const evil = await postJson(
        server.url,
        rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }),
        { origin: 'https://evil.example' },
      );
      assert.equal(evil.status, 403);
      assert.equal(evil.headers.get('www-authenticate'), null);
      assertNoSecrets(evil.text);
      assert.equal(server.calls.length, 0);

      const opaque = await postJson(
        server.url,
        rpc('tools/list', undefined, 2),
        { origin: 'null' },
      );
      assert.equal(opaque.status, 403);

      const allowed = await postJson(
        server.url,
        rpc('tools/list', undefined, 3),
        { origin: 'https://livewiki.foor.tech' },
      );
      assert.equal(allowed.status, 200);
      assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://livewiki.foor.tech');
      assertNoSecrets(allowed.text);

      const preflight = await fetch(server.url, {
        method: 'OPTIONS',
        headers: { origin: 'https://livewiki.foor.tech', 'access-control-request-method': 'POST' },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://livewiki.foor.tech');
      assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /Authorization/);
    } finally {
      await server.close();
    }
  });

  test('GET does not open an SSE stream', async () => {
    const server = await boot();
    try {
      const response = await fetch(server.url, { headers: { accept: 'text/event-stream' } });
      assert.equal(response.status, 405);
    } finally {
      await server.close();
    }
  });

  test('an unsupported protocol header is rejected', async () => {
    const server = await boot();
    try {
      const response = await postJson(
        server.url,
        rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }),
        { 'mcp-protocol-version': 'not-a-version' },
      );
      assert.equal(response.status, 400);
      assertNoSecrets(response.text);
    } finally {
      await server.close();
    }
  });
});

test('package version matches the server version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string; mcpName: string };
  assert.equal(pkg.version, SERVER_VERSION);
  assert.equal(pkg.mcpName, 'io.github.FOOR-tech/livewiki');
  assert.equal(WORKSPACE_NAME.length > 0, true);
});
