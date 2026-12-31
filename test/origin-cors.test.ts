/**
 * Origin checks on /mcp and /api/*: strict Origin parsing, no scheme downgrade on an
 * HTTPS deployment, and CORS headers on every response those routes send.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { createApp, type AppConfig } from '../src/http.ts';
import { TtlCache } from '../src/lib/cache.ts';
import { silentLogger } from '../src/lib/log.ts';
import { MemoryProfileStore } from '../src/store.ts';
import type { Fetcher } from '../src/types.ts';

const noopFetcher: Fetcher = async () => ({ status: 200, url: 'https://example.com', contentType: 'text/plain', text: '', truncated: false });

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    publicUrl: 'https://mcportal.example',
    staticToken: 'test-token',
    staticUser: 'u1',
    allowedGithubUsers: [],
    allowUnauthenticated: false,
    allowedHosts: ['127.0.0.1', 'localhost', 'mcportal.example'],
    allowedOrigins: ['http://localhost:6274'],
    trustProxy: false,
    dataDir: path.join(tmpdir(), 'mcportal-unused'),
    ...overrides,
  };
}

async function withApp(overrides: Partial<AppConfig>, run: (url: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'mcportal-origin-'));
  const server = createApp(baseConfig({ dataDir: dir, ...overrides }), {
    store: new MemoryProfileStore(),
    fetcher: noopFetcher,
    cache: new TtlCache(),
    log: silentLogger,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(url);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}

const auth = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });

describe('Origin checks and CORS headers', () => {
  test('the https origin of the public host is allowed and echoed', async () => {
    await withApp({}, async (url) => {
      const res = await fetch(`${url}/mcp`, { method: 'POST', headers: { ...auth, origin: 'https://mcportal.example' }, body: ping });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), 'https://mcportal.example');
    });
  });

  test('a plain-http origin for the public host is refused on an https deployment', async () => {
    await withApp({}, async (url) => {
      const post = await fetch(`${url}/mcp`, { method: 'POST', headers: { ...auth, origin: 'http://mcportal.example' }, body: ping });
      const preflight = await fetch(`${url}/mcp`, { method: 'OPTIONS', headers: { origin: 'http://mcportal.example' } });
      for (const [method, res] of [['POST', post], ['OPTIONS', preflight]] as const) {
        assert.equal(res.status, 403, method);
        assert.equal(res.headers.get('access-control-allow-origin'), null, method);
      }
    });
  });

  test('opaque, non-http, and non-origin-shaped Origin values are refused', async () => {
    await withApp({}, async (url) => {
      for (const origin of ['null', 'file://mcportal.example', 'https://mcportal.example/', 'https://mcportal.example/path', 'https://mcportal.example?x=1', 'https://mcportal.example#f', 'https://user@mcportal.example', 'https://user:pw@mcportal.example', 'mcportal.example', 'HTTPS://mcportal.example']) {
        const res = await fetch(`${url}/mcp`, { method: 'POST', headers: { ...auth, origin }, body: ping });
        assert.equal(res.status, 403, origin);
        assert.equal(res.headers.get('access-control-allow-origin'), null, origin);
      }
    });
  });

  test('an explicitly listed origin stays allowed, including the local inspector over http', async () => {
    await withApp({}, async (url) => {
      const res = await fetch(`${url}/mcp`, { method: 'OPTIONS', headers: { origin: 'http://localhost:6274' } });
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:6274');
    });
  });

  test('a local http deployment still allows http origins of its own host', async () => {
    await withApp({ publicUrl: 'http://localhost:8787' }, async (url) => {
      const res = await fetch(`${url}/mcp`, { method: 'POST', headers: { ...auth, origin: 'http://localhost:8787' }, body: ping });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:8787');
    });
  });

  test('/mcp error responses carry the CORS headers of an allowed origin', async () => {
    await withApp({}, async (url) => {
      const origin = 'https://mcportal.example';
      const notAllowed = await fetch(`${url}/mcp`, { method: 'GET', headers: { ...auth, origin } });
      assert.equal(notAllowed.status, 405);
      assert.equal(notAllowed.headers.get('access-control-allow-origin'), origin);

      const badJson = await fetch(`${url}/mcp`, { method: 'POST', headers: { ...auth, origin }, body: '{not json' });
      assert.equal(badJson.status, 400);
      assert.equal(badJson.headers.get('access-control-allow-origin'), origin);

      const tooLarge = await fetch(`${url}/mcp`, { method: 'POST', headers: { ...auth, origin }, body: 'x'.repeat(1_000_001) });
      assert.equal(tooLarge.status, 413);
      assert.equal(tooLarge.headers.get('access-control-allow-origin'), origin);

      const unauthorized = await fetch(`${url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: ping });
      assert.equal(unauthorized.status, 401);
      assert.equal(unauthorized.headers.get('access-control-allow-origin'), origin);
    });
  });

  test('state API responses and /api preflights carry the CORS headers of an allowed origin', async () => {
    await withApp({}, async (url) => {
      const origin = 'https://mcportal.example';
      const preflight = await fetch(`${url}/api/v1/call`, { method: 'OPTIONS', headers: { origin } });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), origin);

      const unauthenticated = await fetch(`${url}/api/v1/call`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ calls: [] }) });
      assert.equal(unauthenticated.status, 401);
      assert.equal(unauthenticated.headers.get('access-control-allow-origin'), origin);

      const wrongMethod = await fetch(`${url}/api/v1/call`, { method: 'GET', headers: { ...auth, origin } });
      assert.equal(wrongMethod.status, 405);
      assert.equal(wrongMethod.headers.get('access-control-allow-origin'), origin);

      const downgraded = await fetch(`${url}/api/v1/call`, { method: 'OPTIONS', headers: { origin: 'http://mcportal.example' } });
      assert.equal(downgraded.status, 403);
    });
  });
});
