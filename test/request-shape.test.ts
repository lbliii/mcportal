/** JSON-RPC request shape: method must be a string and params, when present, a plain object. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { TtlCache } from '../src/lib/cache.ts';
import { handleMessage } from '../src/mcp.ts';
import { MemoryProfileStore } from '../src/store.ts';
import type { Fetcher } from '../src/types.ts';

const fetcher: Fetcher = async () => ({ status: 200, url: 'https://example.com', contentType: 'text/plain', text: '', truncated: false });
const ctx = { store: new MemoryProfileStore(), fetcher, cache: new TtlCache(), userId: 'u1' };

describe('JSON-RPC request shape', () => {
  test('object params and missing params are accepted', async () => {
    const withParams = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }, ctx);
    assert.deepEqual(withParams?.result, {});
    const without = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' }, ctx);
    assert.deepEqual(without?.result, {});
  });

  test('primitive, null and array params are invalid requests', async () => {
    for (const params of ['x', 3, true, null, [], [{ name: 'ping' }]]) {
      const res = await handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params }, ctx);
      assert.equal(res?.error?.code, -32600, JSON.stringify(params));
      assert.equal(res?.id, 7);
    }
  });

  test('a non-string method is an invalid request', async () => {
    for (const method of [3, null, {}, ['ping']]) {
      const res = await handleMessage({ jsonrpc: '2.0', id: 8, method }, ctx);
      assert.equal(res?.error?.code, -32600, JSON.stringify(method));
    }
  });
});
