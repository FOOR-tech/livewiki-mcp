import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseBearer } from '../src/auth.js';
import { resolveHttpConfig, resolveStdioConfig, isHttpMode, parseArgs } from '../src/config.js';
import { checkHost, checkOrigin } from '../src/origin.js';
import { clientAddress, TokenBucketLimiter } from '../src/rate-limit.js';
import { redactSecrets } from '../src/redact.js';
import { TENANT, TOKEN } from './helpers.js';

describe('origin', () => {
  test('missing Origin is allowed and any other Origin must be listed', () => {
    assert.equal(checkOrigin(undefined, []).ok, true);
    assert.equal(checkOrigin('', ['https://livewiki.foor.tech']).ok, true);
    assert.equal(checkOrigin('https://evil.example', ['https://livewiki.foor.tech']).ok, false);
    assert.equal(checkOrigin('null', ['https://livewiki.foor.tech']).ok, false);
    assert.equal(checkOrigin('https://evil.example', []).ok, false);
    const allowed = checkOrigin('https://livewiki.foor.tech/path', ['https://livewiki.foor.tech']);
    assert.equal(allowed.ok, false);
    const exact = checkOrigin('https://livewiki.foor.tech', ['https://livewiki.foor.tech']);
    assert.equal(exact.ok, true);
    assert.equal(exact.corsOrigin, 'https://livewiki.foor.tech');
    assert.equal(checkHost('evil.example', ['livewiki-api.foor.tech']), false);
    assert.equal(checkHost('livewiki-api.foor.tech', ['livewiki-api.foor.tech']), true);
    assert.equal(checkHost('anything.test', []), true);
    assert.equal(checkHost('bad\r\nHost', []), false);
  });
});

describe('rate limit', () => {
  test('token bucket refills on the injected clock and ignores a spoofed forwarding header by default', () => {
    let now = 0;
    const limiter = new TokenBucketLimiter(1, 1, () => now);
    assert.equal(limiter.take('10.0.0.1').ok, true);
    assert.equal(limiter.take('10.0.0.1').ok, false);
    assert.equal(limiter.take('10.0.0.2').ok, true);
    now = 1000;
    assert.equal(limiter.take('10.0.0.1').ok, true);

    assert.equal(clientAddress('127.0.0.1', '10.1.1.1', false), '127.0.0.1');
    assert.equal(clientAddress('127.0.0.1', '10.1.1.1, 10.0.0.9', true), '10.1.1.1');
    assert.equal(clientAddress('::ffff:127.0.0.1', undefined, false), '127.0.0.1');
    assert.equal(clientAddress('127.0.0.1', TOKEN, true), '127.0.0.1');
  });
});

describe('config', () => {
  test('http mode drops the process token and stdio still requires it', () => {
    const env = {
      LIVEWIKI_API_URL: 'https://livewiki-api.example/',
      LIVEWIKI_API_TOKEN: TOKEN,
      LIVEWIKI_TENANT: TENANT,
      LIVEWIKI_TRANSPORT: 'http',
    };
    const httpConfig = resolveHttpConfig(parseArgs([]), env);
    assert.equal(JSON.stringify(httpConfig).includes(TOKEN), false);
    assert.equal(httpConfig.baseUrl, 'https://livewiki-api.example');
    assert.equal(httpConfig.defaultTenant, TENANT);
    assert.equal(httpConfig.host, '127.0.0.1');
    assert.equal(httpConfig.path, '/mcp');
    assert.equal(isHttpMode(parseArgs(['--http']), {}), true);
    assert.equal(isHttpMode(parseArgs([]), env), true);

    const missing = resolveStdioConfig(parseArgs([]), {});
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.match(missing.message, /LIVEWIKI_API_URL, LIVEWIKI_API_TOKEN, LIVEWIKI_TENANT/);
      assert.equal(missing.message.includes(TOKEN), false);
    }
    const present = resolveStdioConfig(parseArgs(['--base-url=https://livewiki-api.example', '--token', TOKEN, '--tenant', TENANT]), {});
    assert.equal(present.ok, true);
    if (present.ok) assert.equal(present.config.token, TOKEN);
  });
});

describe('redact and bearer', () => {
  test('secrets are stripped and only a single bearer token is accepted', () => {
    const redacted = redactSecrets(`Authorization: Bearer ${TOKEN} jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturevalue`);
    assert.equal(redacted.includes(TOKEN), false);
    assert.equal(redacted.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.equal(parseBearer(undefined).kind, 'absent');
    assert.equal(parseBearer('Bearer short').kind, 'malformed');
    assert.equal(parseBearer(`Bearer ${TOKEN}`).kind, 'ok');
    assert.equal(parseBearer([`Bearer ${TOKEN}`]).kind, 'malformed');
  });
});
