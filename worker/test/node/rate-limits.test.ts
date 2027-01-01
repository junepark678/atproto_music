import { fixedClock } from '@atmusic/core/test-support/clock';
import { seededRandom } from '@atmusic/core/test-support/random';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FixedWindowSet } from '../../src/http/limits';
import type { RequestCtx, RouteDef } from '../../src/http/types';
import { createClientIpPolicy, resolveClientIp } from '../../src/node/client-ip';
import { createDispatcher } from '../../src/node/dispatch';
import { type BridgeServer, createServer } from '../../src/node/http-bridge';

const ORIGIN = 'https://music.example.test';
const servers: BridgeServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

async function setup() {
  const clock = fixedClock();
  const calls: string[] = [];
  const clientIpPolicy = createClientIpPolicy({ mode: 'x-forwarded-for', trustedProxies: '192.0.2.254' });
  const routes: RouteDef[] = [
    {
      method: 'GET',
      pattern: '/api/v1/meta',
      handler: async () => {
        calls.push('read');
        return Response.json({});
      },
    },
    {
      method: 'POST',
      pattern: '/api/v1/test/write',
      handler: async () => {
        calls.push('write');
        return Response.json({});
      },
    },
  ];
  const dispatch = createDispatcher({
    routes,
    assets: null,
    random: seededRandom(43),
    rateNow: () => clock.nowMs(),
    lookupSession: (cookie) =>
      cookie === null
        ? null
        : {
            did: cookie.includes('alice') ? 'did:plc:alice' : cookie,
            token: '',
            tokenHash: '',
            createdAtMs: 0,
            expiresAtMs: Number.MAX_SAFE_INTEGER,
            lastSeenMs: 0,
            renewCookie: null,
          },
    context: (request, info, requestId): RequestCtx => ({
      env: { LEXICON_PREFIX: '', NAMESPACE_OWNERSHIP_REF: '', NAMESPACE_PUBLICATION_REF: '' },
      index: {} as RequestCtx['index'],
      requestId,
      clock,
      cursorKey: {} as CryptoKey,
      clientIp: resolveClientIp(clientIpPolicy, info.peer, request.headers),
      app: {} as RequestCtx['app'],
      peer: info.peer ?? '',
    }),
    log: { log: () => undefined },
  });
  const bridge = createServer({
    publicOrigin: ORIGIN,
    listen: { host: '127.0.0.1', port: 0 },
    handler: (request, info) =>
      dispatch(request, { ...info, peer: request.headers.get('x-fixture-peer') ?? info.peer }),
    random: seededRandom(44),
  });
  servers.push(bridge);
  const address = await bridge.start();
  const send = (path: string, method = 'GET', headers?: HeadersInit, peer = '192.0.2.1') =>
    fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: { host: address.authority, 'x-fixture-peer': peer, ...Object.fromEntries(new Headers(headers)) },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
  return { clock, calls, send };
}

describe('application fixed-window limits', () => {
  it('allows 120 anonymous public reads per trusted IP, refuses 121 with exact remainder, and rolls over', async () => {
    const { clock, calls, send } = await setup();
    for (let i = 0; i < 120; i++)
      expect((await send('/api/v1/meta', 'GET', { 'x-forwarded-for': `198.51.100.${i}` })).status).toBe(200);
    const refused = await send('/api/v1/meta', 'GET', { 'x-forwarded-for': '203.0.113.9' });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('60');
    expect(calls).toHaveLength(120);
    expect((await send('/api/v1/meta', 'GET', undefined, '192.0.2.2')).status).toBe(200);
    clock.advance(59_999);
    const lastSecond = await send('/api/v1/meta');
    expect(lastSecond.status).toBe(429);
    expect(lastSecond.headers.get('retry-after')).toBe('1');
    clock.advance(1);
    expect((await send('/api/v1/meta')).status).toBe(200);
  });

  it('keeps signed-in reads out of the IP budget and shares 60 mutations per DID across sessions', async () => {
    const { calls, send } = await setup();
    for (let i = 0; i < 120; i++) expect((await send('/api/v1/meta')).status).toBe(200);
    expect((await send('/api/v1/meta', 'GET', { cookie: 'did:plc:alice-session' })).status).toBe(200);
    for (let i = 0; i < 60; i++)
      expect((await send('/api/v1/test/write', 'POST', { cookie: `did:plc:alice-session-${i}` })).status).toBe(200);
    const refused = await send('/api/v1/test/write', 'POST', { cookie: 'alice-another-session' });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('60');
    expect((await send('/api/v1/test/write', 'POST', { cookie: 'did:plc:bob' })).status).toBe(200);
    expect(calls).toHaveLength(182);
  });

  it('keeps the map bounded and expires idle IPs at the HTTP boundary', async () => {
    const { clock, send } = await setup();
    for (let i = 0; i < 120; i++) expect((await send('/api/v1/meta', 'GET', undefined, '192.0.2.10')).status).toBe(200);
    for (let i = 1; i <= 10_000; i++) {
      const response = await send('/api/v1/meta', 'GET', undefined, `2001:db8:${i.toString(16)}::1`);
      expect(response.status, `distinct key ${i}`).toBe(200);
    }
    expect((await send('/api/v1/meta', 'GET', undefined, '192.0.2.10')).status).toBe(200);
    clock.advance(60_000);
    expect((await send('/api/v1/meta', 'GET', undefined, '2001:db8:ffff::1')).status).toBe(200);
  }, 120_000);

  it('expires old entries from the LRU head without scanning live entries', () => {
    const clock = fixedClock();
    const rates = new FixedWindowSet(120, 60_000, () => clock.nowMs());
    for (let i = 0; i < 10_000; i++) rates.take(`ip:${i}`);
    const iterator = Map.prototype[Symbol.iterator];
    let scanned = 0;
    const spy = vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(function <K, V>(this: Map<K, V>) {
      const entries = iterator.call(this);
      const map = this;
      return {
        next() {
          const result = entries.next();
          if (map.size === 10_000 && !result.done) scanned++;
          return result;
        },
        [Symbol.iterator]() {
          return this;
        },
      } as unknown as MapIterator<[K, V]>;
    });
    try {
      rates.take('ip:0');
      expect(scanned).toBe(1);
    } finally {
      spy.mockRestore();
    }
    clock.advance(60_000);
    rates.take('fresh');
    expect(rates.size).toBe(1);
  });
});
