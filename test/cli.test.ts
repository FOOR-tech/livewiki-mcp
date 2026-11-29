import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { ACCEPT, TOKEN } from './helpers.js';

const STDIO_CONFIG_SNIPPET = 'Required: LIVEWIKI_API_URL, LIVEWIKI_API_TOKEN, LIVEWIKI_TENANT';

function spawnCli(args: string[], env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, ['dist/cli.js', ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
}

test('stdio exits 2 without configuration and does not print a token', async () => {
  const child = spawnCli([], {
    LIVEWIKI_API_TOKEN: TOKEN,
    LIVEWIKI_API_URL: '',
    LIVEWIKI_TENANT: '',
  });
  const chunks: Buffer[] = [];
  const out: Buffer[] = [];
  child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
  const [code] = (await once(child, 'exit')) as [number | null];
  const stderr = Buffer.concat(chunks).toString('utf8');
  const stdout = Buffer.concat(out).toString('utf8');
  assert.equal(code, 2);
  assert.match(stderr, new RegExp(STDIO_CONFIG_SNIPPET.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(stderr.includes(TOKEN), false);
  assert.equal(stdout.includes(TOKEN), false);
});

test('stdio tool call stays on stdout and the token stays out of the logs', async () => {
  const hits: Array<{ authorization: string | undefined; url: string }> = [];
  const api = createServer((req, res) => {
    hits.push({ authorization: req.headers.authorization, url: req.url ?? '' });
    res.setHeader('content-type', 'application/json');
    if ((req.url ?? '').includes('/wikis')) {
      res.end(JSON.stringify({ data: [{ id: '1', slug: 'handbook', name: 'Handbook' }] }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', () => resolve()));
  const address = api.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const child = spawnCli([], {
    LIVEWIKI_API_URL: `http://127.0.0.1:${port}`,
    LIVEWIKI_TENANT: 'acme',
    LIVEWIKI_API_TOKEN: TOKEN,
  });

  const stderrChunks: Buffer[] = [];
  child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
  const stdout = lines(child.stdout);

  try {
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '0' },
        },
      })}\n`,
    );
    const initialized = (await nextWithId(stdout, 1)) as {
      result: { serverInfo: { version: string }; capabilities: { tools: unknown } };
    };
    assert.equal(initialized.result.serverInfo.version, '1.2.0');
    assert.ok(initialized.result.capabilities.tools);

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    const listed = (await nextWithId(stdout, 2)) as {
      result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
    };
    assert.equal(listed.result.tools.length, 5);
    assert.equal(listed.result.tools.every((tool) => tool.annotations?.readOnlyHint === true), true);

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'livewiki_list_wikis', arguments: {} },
      })}\n`,
    );
    const called = (await nextWithId(stdout, 3)) as { result: { content: Array<{ text: string }> } };
    assert.match(called.result.content[0].text, /Handbook/);
    assert.equal(JSON.stringify(called).includes(TOKEN), false);
    assert.equal(hits.some((hit) => hit.authorization === `Bearer ${TOKEN}` && hit.url?.includes('/tenants/acme/wikis')), true);

    const stderr = Buffer.concat(stderrChunks).toString('utf8');
    assert.match(stderr, /connected to http:\/\/127\.0\.0\.1:\d+ as tenant "acme"/);
    assert.equal(stderr.includes(TOKEN), false);
  } finally {
    child.kill();
    await closeServer(api);
  }
});

test('http mode ignores the process token', async () => {
  const hits: string[] = [];
  const api = createServer((req, res) => {
    hits.push(req.url ?? '');
    res.statusCode = 500;
    res.end('nope');
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', () => resolve()));
  const address = api.address();
  const apiPort = typeof address === 'object' && address ? address.port : 0;
  const child = spawnCli(['--http', '--port=0'], {
    LIVEWIKI_API_URL: `http://127.0.0.1:${apiPort}`,
    LIVEWIKI_API_TOKEN: TOKEN,
    LIVEWIKI_TENANT: 'tenant-canary-9f3a',
    LIVEWIKI_RATE_LIMIT_BURST: '20',
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  try {
    const url = await waitForListen(child, () => stderr);
    assert.equal(stderr.includes(TOKEN), false);
    assert.match(stderr, /ignores LIVEWIKI_API_TOKEN/);

    const listed = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: ACCEPT },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      }),
    });
    const listedText = await listed.text();
    assert.equal(listed.status, 200);
    assert.equal(listedText.includes(TOKEN), false);
    assert.equal(listedText.includes('tenant-canary-9f3a'), false);
    assert.equal(hits.length, 0);

    const denied = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: ACCEPT },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'livewiki_list_wikis', arguments: {} },
      }),
    });
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get('www-authenticate') ?? '', /^Bearer /);
    assert.equal((await denied.text()).includes(TOKEN), false);
    assert.equal(hits.length, 0);
  } finally {
    child.kill();
    await closeServer(api);
  }
});

function lines(stream: NodeJS.ReadableStream): { next: () => Promise<string> } {
  let buffer = '';
  const queued: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      const waiter = waiters.shift();
      if (waiter) waiter(line);
      else queued.push(line);
      index = buffer.indexOf('\n');
    }
  });
  return {
    next: () => {
      const existing = queued.shift();
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for stdout')), 5000);
        waiters.push((line) => {
          clearTimeout(timer);
          resolve(line);
        });
      });
    },
  };
}

async function waitForListen(child: ChildProcessWithoutNullStreams, read: () => string): Promise<string> {
  const started = Date.now();
  while (Date.now() - started < 5000) {
    const match = read().match(/listening on (\S+)/);
    if (match) {
      const hostPort = match[1];
      return `http://${hostPort}`;
    }
    if (child.exitCode !== null) throw new Error(`cli exited early: ${read()}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`cli did not listen: ${read()}`);
}

async function nextWithId(stdout: { next: () => Promise<string> }, id: number): Promise<unknown> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const message = JSON.parse(await stdout.next()) as { id?: number };
    if (message.id === id) return message;
  }
  throw new Error(`no stdout response for id ${id}`);
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}
