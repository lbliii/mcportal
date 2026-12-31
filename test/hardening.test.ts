/**
 * Hardening tests:
 *  1. ChatGPT MCP Apps & OAuth 2.1 readiness (CORS preflight, _meta.ui CSP/domain, CIMD, RFC 9207 iss, Cache-Control: no-store, safeAreaInsets)
 *  2. Multi-instance safety (two-instance OAuth sign-in, shared budget, shared rate limiter, watch-worker lease)
 *  3. Operational metrics (cache hit rate, upstream fetch latency p50/p95, per-tool latency p50/p95, /admin/metrics.json)
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { Accounts, makeBootstrap, memoryPersistence } from '../src/accounts.ts';
import { MemoryPendingAuthStore } from '../src/auth/pending.ts';
import type { WorkerLease } from '../src/db/runtime.ts';
import { DocumentExperienceStore } from '../src/experiences.ts';
import { createApp, type AppConfig } from '../src/http.ts';
import { UsageBudget } from '../src/lib/budget.ts';
import { TtlCache } from '../src/lib/cache.ts';
import { sha256Url } from '../src/lib/ids.ts';
import { silentLogger } from '../src/lib/log.ts';
import { LatencyWindow, ToolMetrics, percentile } from '../src/lib/metrics.ts';
import { RateLimiter } from '../src/lib/rate-limit.ts';
import { handleMessage, MCP_APP_MIME, roomHtml } from '../src/mcp.ts';
import { startWatchWorker } from '../src/reading-watches.ts';
import { MemoryProfileStore } from '../src/store.ts';
import type { Fetcher } from '../src/types.ts';

function listen(server: ReturnType<typeof createApp>): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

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

const noopFetcher: Fetcher = async () => ({
  status: 200,
  url: 'https://example.com',
  contentType: 'text/plain',
  text: '', truncated: false,
});

describe('Priority 1: ChatGPT readiness', () => {
  test('OPTIONS /mcp and POST /mcp support CORS for allowed origins while blocking disallowed origins', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcportal-cors-'));
    const server = createApp(baseConfig({ dataDir: dir }), {
      store: new MemoryProfileStore(),
      fetcher: noopFetcher,
      cache: new TtlCache(),
      log: silentLogger,
    });
    const { url, close } = await listen(server);
    try {
      // Allowed origin (e.g. MCP Inspector at http://localhost:6274)
      const preflight = await fetch(`${url}/mcp`, {
        method: 'OPTIONS',
        headers: { origin: 'http://localhost:6274' },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:6274');
      assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/);
      assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /mcp-protocol-version/i);

      // Disallowed origin is still rejected (DNS-rebinding protection)
      const evil = await fetch(`${url}/mcp`, {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example' },
      });
      assert.equal(evil.status, 403);

      // Authenticated POST with allowed origin echoes ACAO
      const rpc = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          origin: 'http://localhost:6274',
          authorization: 'Bearer test-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(rpc.status, 200);
      assert.equal(rpc.headers.get('access-control-allow-origin'), 'http://localhost:6274');
      assert.equal(rpc.headers.get('vary'), 'Origin');
    } finally {
      await close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('resources/list and resources/read include full MCP Apps CSP and HTTPS domain when hosted', async () => {
    const ctx = {
      store: new MemoryProfileStore(),
      fetcher: noopFetcher,
      cache: new TtlCache(),
      userId: 'u1',
      updateOrigin: 'https://mcportal.lol',
    };
    const listRes = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, ctx);
    const resource = (listRes?.result as { resources: Array<{ uri: string; mimeType: string; _meta: { ui: { csp: Record<string, string[]>; prefersBorder: boolean; domain?: string } } }> }).resources[0]!;
    assert.equal(resource.mimeType, MCP_APP_MIME);
    assert.deepEqual(resource._meta.ui.csp, {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    });
    assert.equal(resource._meta.ui.prefersBorder, false);
    assert.equal(resource._meta.ui.domain, 'https://mcportal.lol');

    const readRes = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: resource.uri } }, ctx);
    const content = (readRes?.result as { contents: Array<{ mimeType: string; text: string; _meta: { ui: { domain?: string; csp: Record<string, string[]> } } }> }).contents[0]!;
    assert.equal(content.mimeType, MCP_APP_MIME);
    assert.equal(content._meta.ui.domain, 'https://mcportal.lol');
    assert.deepEqual(content._meta.ui.csp.frameDomains, []);

    // Local HTTP omits domain
    const localList = await handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list' }, { ...ctx, updateOrigin: 'http://localhost:8787' });
    const localRes = (localList?.result as { resources: Array<{ _meta: { ui: { domain?: string } } }> }).resources[0]!;
    assert.equal(localRes._meta.ui.domain, undefined);
  });

  test('roomHtml handles hostContext.safeAreaInsets for fullscreen composer clearance', async () => {
    const html = await roomHtml();
    assert.match(html, /safeAreaInsets/);
    assert.match(html, /--mp-safe-bottom/);
    assert.match(html, /:root.fullscreen body/);
  });

  test('OAuth 2.1 ChatGPT CIMD flow: metadata, RFC 9207 iss, PKCE S256, and Cache-Control: no-store', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcportal-chatgpt-oauth-'));
    const chatgptClientId = 'https://chatgpt.com/oauth/client.json';
    const chatgptRedirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const fetcher: Fetcher = async (url) => {
      if (url === chatgptClientId) {
        return {
          status: 200,
          url,
          contentType: 'application/json',
          truncated: false, text: JSON.stringify({
            client_id: chatgptClientId,
            client_name: 'ChatGPT',
            redirect_uris: [chatgptRedirect],
            token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
          }),
        };
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        return { status: 200, url, contentType: 'application/json', truncated: false, text: JSON.stringify({ access_token: 'gho_test' }) };
      }
      if (url === 'https://api.github.com/user') {
        return { status: 200, url, contentType: 'application/json', truncated: false, text: JSON.stringify({ id: 42, login: 'lawrence' }) };
      }
      return { status: 404, url, contentType: 'text/plain', text: 'not found', truncated: false };
    };

    const server = createApp(
      baseConfig({
        dataDir: dir,
        publicUrl: 'http://127.0.0.1:8787',
        staticToken: undefined,
        github: { clientId: 'gh-id', clientSecret: 'gh-secret' },
      }),
      { store: new MemoryProfileStore(), fetcher, cache: new TtlCache(), log: silentLogger },
    );
    const { url, close } = await listen(server);
    try {
      // 1. Protected resource metadata (both root and /mcp suffix)
      const prm = await (await fetch(`${url}/.well-known/oauth-protected-resource/mcp`)).json() as Record<string, unknown>;
      assert.equal(prm.resource, 'http://127.0.0.1:8787/mcp');
      assert.equal(prm.resource_documentation, 'http://127.0.0.1:8787/');
      assert.equal(prm.resource_policy_uri, 'http://127.0.0.1:8787/privacy');
      assert.equal(prm.resource_tos_uri, 'http://127.0.0.1:8787/terms');

      // 2. Auth server metadata
      const asm = await (await fetch(`${url}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
      assert.equal(asm.client_id_metadata_document_supported, true);
      assert.equal(asm.authorization_response_iss_parameter_supported, true);
      assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);

      // 3. Full CIMD + PKCE flow
      const verifier = 'a'.repeat(43);
      const challenge = sha256Url(verifier);
      const authUrl = new URL(`${url}/oauth/authorize`);
      authUrl.searchParams.set('client_id', chatgptClientId);
      authUrl.searchParams.set('redirect_uri', chatgptRedirect);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('resource', 'http://127.0.0.1:8787/mcp');
      authUrl.searchParams.set('state', 'st-chatgpt');

      const consentRes = await fetch(authUrl);
      assert.equal(consentRes.status, 200);
      const cookie = (consentRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      const consentHtml = await consentRes.text();
      const txn = consentHtml.match(/name="txn" value="([^"]+)"/)?.[1];
      assert.ok(txn);

      const approveRes = await fetch(`${url}/oauth/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
        body: new URLSearchParams({ txn, decision: 'approve' }),
      });
      assert.equal(approveRes.status, 302);
      const ghState = new URL(approveRes.headers.get('location')!).searchParams.get('state')!;

      const cbRes = await fetch(`${url}/oauth/callback?code=gh_code&state=${encodeURIComponent(ghState)}`, {
        redirect: 'manual',
        headers: { cookie },
      });
      assert.equal(cbRes.status, 302);
      const cbTarget = new URL(cbRes.headers.get('location')!);
      assert.equal(cbTarget.origin + cbTarget.pathname, chatgptRedirect);
      assert.equal(cbTarget.searchParams.get('iss'), 'http://127.0.0.1:8787');
      assert.equal(cbTarget.searchParams.get('state'), 'st-chatgpt');
      const code = cbTarget.searchParams.get('code')!;

      const tokenRes = await fetch(`${url}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: chatgptRedirect,
          client_id: chatgptClientId,
          code_verifier: verifier,
          resource: 'http://127.0.0.1:8787/mcp',
        }),
      });
      assert.equal(tokenRes.status, 200);
      assert.equal(tokenRes.headers.get('cache-control'), 'no-store');
      assert.equal(tokenRes.headers.get('pragma'), 'no-cache');
      const tokens = (await tokenRes.json()) as { access_token: string };
      assert.ok(tokens.access_token);
    } finally {
      await close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Priority 2: Multi-instance safety (two-instance simulations)', () => {
  test('OAuth sign-in hops across Instance A -> Instance B -> Instance A using shared PendingAuthStore', async () => {
    const sharedAuth = memoryPersistence();
    const sharedAccounts = memoryPersistence();
    const sharedPending = new MemoryPendingAuthStore();
    const sharedLimits = new Map<string, RateLimiter>();
    const makeLimiter = (name: string, limit: number, windowMs: number) => {
      let rl = sharedLimits.get(name);
      if (!rl) { rl = new RateLimiter(limit, windowMs); sharedLimits.set(name, rl); }
      return rl;
    };
    const fetcher: Fetcher = async (url) => {
      if (url === 'https://github.com/login/oauth/access_token') {
        return { status: 200, url, contentType: 'application/json', truncated: false, text: JSON.stringify({ access_token: 'gho_multi' }) };
      }
      if (url === 'https://api.github.com/user') {
        return { status: 200, url, contentType: 'application/json', truncated: false, text: JSON.stringify({ id: 77, login: 'replica-user' }) };
      }
      return { status: 404, url, contentType: 'text/plain', text: '', truncated: false };
    };

    const makeInstance = () => {
      const accounts = new Accounts(sharedAccounts, makeBootstrap([], []));
      return createApp(
        baseConfig({
          publicUrl: 'http://127.0.0.1:8787',
          staticToken: undefined,
          github: { clientId: 'gh-id', clientSecret: 'gh-secret' },
        }),
        {
          store: new MemoryProfileStore(),
          fetcher,
          cache: new TtlCache(),
          log: silentLogger,
          authPersistence: sharedAuth,
          accounts,
          pendingAuth: sharedPending,
          rateLimiterFactory: makeLimiter,
        },
      );
    };

    const instA = await listen(makeInstance());
    const instB = await listen(makeInstance());
    try {
      // Register on Instance A
      const regRes = await fetch(`${instA.url}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'MultiApp', redirect_uris: ['https://app.example/cb'] }),
      });
      assert.equal(regRes.status, 201);
      const { client_id } = (await regRes.json()) as { client_id: string };

      // Start consent on Instance A
      const verifier = 'b'.repeat(43);
      const challenge = sha256Url(verifier);
      const authUrl = new URL(`${instA.url}/oauth/authorize`);
      authUrl.searchParams.set('client_id', client_id);
      authUrl.searchParams.set('redirect_uri', 'https://app.example/cb');
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      const consentRes = await fetch(authUrl);
      const cookie = (consentRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      const txn = (await consentRes.text()).match(/name="txn" value="([^"]+)"/)?.[1]!;

      // Approve on Instance B (concurrent double-submit on A & B: only one succeeds)
      const [approveB, replayA] = await Promise.all([
        fetch(`${instB.url}/oauth/authorize`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
          body: new URLSearchParams({ txn, decision: 'approve' }),
        }),
        fetch(`${instA.url}/oauth/authorize`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
          body: new URLSearchParams({ txn, decision: 'approve' }),
        }),
      ]);
      const statuses = [approveB.status, replayA.status].sort();
      assert.deepEqual(statuses, [302, 400]);
      const winner = approveB.status === 302 ? approveB : replayA;
      const ghState = new URL(winner.headers.get('location')!).searchParams.get('state')!;

      // GitHub callback lands on Instance B
      const cbRes = await fetch(`${instB.url}/oauth/callback?code=gh_ok&state=${encodeURIComponent(ghState)}`, {
        redirect: 'manual',
        headers: { cookie },
      });
      assert.equal(cbRes.status, 302);
      const code = new URL(cbRes.headers.get('location')!).searchParams.get('code')!;

      // Token exchange lands on Instance A, and replay on Instance B is rejected (single-use)
      const tokA = await fetch(`${instA.url}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'https://app.example/cb',
          client_id,
          code_verifier: verifier,
        }),
      });
      assert.equal(tokA.status, 200);
      const { access_token } = (await tokA.json()) as { access_token: string };

      const tokB = await fetch(`${instB.url}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'https://app.example/cb',
          client_id,
          code_verifier: verifier,
        }),
      });
      assert.equal(tokB.status, 400);

      // Access token issued by Instance A authenticates immediately on Instance B
      const mcpB = await fetch(`${instB.url}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(mcpB.status, 200);
    } finally {
      await instA.close();
      await instB.close();
    }
  });

  test('shared UsageBudget enforces combined limit across two instances', async () => {
    let clock = 1_000_000;
    const sharedBudget = new UsageBudget({ perMinute: 5, perDay: 100, globalPerDay: 1000 }, () => clock);
    const makeCtx = () => ({
      store: new MemoryProfileStore(),
      fetcher: noopFetcher,
      cache: new TtlCache(),
      userId: 'u-shared',
      budget: sharedBudget,
    });
    const ctxA = makeCtx();
    const ctxB = makeCtx();

    // list_sources costs 1 unit: 3 on A + 2 on B = 5 (all succeed); 6th on B is rate_limited
    for (let i = 0; i < 3; i++) {
      const r = await handleMessage({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'list_sources', arguments: {} } }, ctxA);
      assert.equal((r?.result as { isError?: boolean }).isError, undefined);
    }
    for (let i = 0; i < 2; i++) {
      const r = await handleMessage({ jsonrpc: '2.0', id: 10 + i, method: 'tools/call', params: { name: 'list_sources', arguments: {} } }, ctxB);
      assert.equal((r?.result as { isError?: boolean }).isError, undefined);
    }
    const denied = await handleMessage({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'list_sources', arguments: {} } }, ctxB);
    assert.equal((denied?.result as { isError?: boolean }).isError, true);
    assert.equal((denied?.result as { structuredContent?: { error?: { code?: string } } }).structuredContent?.error?.code, 'rate_limited');

    // After minute window expires, Instance A succeeds again
    clock += 61_000;
    const recovered = await handleMessage({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'list_sources', arguments: {} } }, ctxA);
    assert.equal((recovered?.result as { isError?: boolean }).isError, undefined);
  });

  test('watch worker lease prevents two instances from running overlapping passes', async () => {
    const store = new DocumentExperienceStore(memoryPersistence());
    let holder: string | null = null;
    let activePasses = 0;
    let maxConcurrent = 0;
    let totalPasses = 0;

    const makeLease = (id: string): WorkerLease => ({
      async acquire() {
        if (holder) return null;
        holder = id;
        return {
          fence: {
            name: 'watch-worker', owner: id, token: id, now: Date.now,
            assertHeld: async () => { if (holder !== id) throw new Error('lease lost'); },
          },
          renew: async () => holder === id,
          release: async () => { if (holder === id) holder = null; },
        };
      },
    });

    // Spy on store.owners() to track concurrent worker passes
    const origOwners = store.owners.bind(store);
    store.owners = async () => {
      activePasses++;
      totalPasses++;
      maxConcurrent = Math.max(maxConcurrent, activePasses);
      await new Promise((r) => setTimeout(r, 40));
      activePasses--;
      return origOwners();
    };

    const mkCtx = (owner: string) => ({
      store: new MemoryProfileStore(),
      experiences: store,
      fetcher: noopFetcher,
      cache: new TtlCache(),
      userId: owner,
    });

    const stopA = startWatchWorker(store, mkCtx, silentLogger, { firstAfterMs: 10, everyMs: 5000 }, () => true, makeLease('inst-a'));
    const stopB = startWatchWorker(store, mkCtx, silentLogger, { firstAfterMs: 10, everyMs: 5000 }, () => true, makeLease('inst-b'));
    await new Promise((r) => setTimeout(r, 120));
    stopA();
    stopB();

    assert.equal(maxConcurrent, 1, 'at most one instance runs a watch pass at a time');
    assert.equal(totalPasses, 1, 'second instance skipped while first held the lease');
  });
});

describe('Priority 3: Operational metrics', () => {
  test('TtlCache tracks hits, misses, coalesced, hitRate and fetchLatency p50/p95', async () => {
    let clock = 1000;
    const cache = new TtlCache({ now: () => clock });

    // 10 misses with deterministic durations: 10, 20, ..., 100 ms
    for (let i = 1; i <= 10; i++) {
      await cache.get(`k:${i}`, 60, async () => {
        clock += i * 10;
        return { i };
      });
    }
    // 10 hits
    for (let i = 1; i <= 10; i++) {
      await cache.get(`k:${i}`, 60, async () => ({ i: 999 }));
    }
    // 2 concurrent calls for a new key -> 1 miss + 1 coalesced
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const p1 = cache.get('k:shared', 60, async () => { await gate; clock += 50; return 'ok'; });
    const p2 = cache.get('k:shared', 60, async () => 'never');
    release();
    await Promise.all([p1, p2]);

    const s = cache.stats();
    assert.equal(s.hits, 10);
    assert.equal(s.misses, 11);
    assert.equal(s.coalesced, 1);
    assert.equal(s.hitRate, Math.round((10 / 21) * 1000) / 1000);
    assert.equal(s.fetchLatency.count, 11);
    assert.equal(s.fetchLatency.p50Ms, 50);
    assert.equal(s.fetchLatency.p95Ms, 100);
    assert.equal(s.fetchLatency.maxMs, 100);
  });

  test('ToolMetrics computes per-tool p50/p95 and LatencyWindow bounds memory', () => {
    assert.equal(percentile([], 50), 0);
    const win = new LatencyWindow(5);
    for (const ms of [10, 20, 30, 40, 50, 100]) win.record(ms);
    const summary = win.summary();
    assert.equal(summary.count, 6);
    assert.equal(summary.maxMs, 100);
    assert.equal(summary.p50Ms, 40); // ring holds [100, 20, 30, 40, 50] -> sorted [20, 30, 40, 50, 100]

    const metrics = new ToolMetrics();
    for (const ms of [5, 10, 15, 20, 200]) metrics.record('open_room', 'ok', ms);
    const snap = metrics.snapshot();
    assert.equal(snap.tools[0]!.tool, 'open_room');
    assert.equal(snap.tools[0]!.p50Ms, 15);
    assert.equal(snap.tools[0]!.p95Ms, 200);
  });
});
