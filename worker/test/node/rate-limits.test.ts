import { fixedClock } from '@atmusic/core/test-support/clock';
import { seededRandom } from '@atmusic/core/test-support/random';
import { afterEach, describe, expect, it } from 'vitest';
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
  it('keeps a recently used exhausted IP limited after 10,000 other keys arrive and expires idle IPs at the HTTP boundary', async () => {
    const evictionClock = fixedClock();
    const eviction = new FixedWindowSet(120, 60_000, () => evictionClock.nowMs());
    for (let i = 0; i < 120; i++) eviction.take('oldest-exhausted');
    for (let i = 0; i < 120; i++) eviction.take('recent-exhausted');
    for (let i = 0; i < 9_998; i++) eviction.take(`other:${i}`);
    expect(eviction.size).toBe(10_000);
    expect(eviction.take('recent-exhausted').allowed).toBe(false);
    expect(eviction.take('one-more').allowed).toBe(true);
    expect(eviction.size).toBe(10_000);
    expect(eviction.take('oldest-exhausted').allowed).toBe(true);
    expect(eviction.take('recent-exhausted').allowed).toBe(false);

    const { clock, send } = await setup();
    for (let i = 0; i < 120; i++) expect((await send('/api/v1/meta', 'GET', undefined, '192.0.2.10')).status).toBe(200);
    const exhausted = await send('/api/v1/meta', 'GET', undefined, '192.0.2.10');
    expect([exhausted.status, exhausted.headers.get('retry-after')]).toEqual([429, '60']);
    for (let i = 1; i <= 9_999; i++) {
      const response = await send('/api/v1/meta', 'GET', undefined, `2001:db8:${i.toString(16)}::1`);
      expect(response.status, `distinct key ${i}`).toBe(200);
    }
    expect((await send('/api/v1/meta', 'GET', undefined, '192.0.2.10')).status).toBe(429);
    expect((await send('/api/v1/meta', 'GET', undefined, '2001:db8:ffff::1')).status).toBe(200);
    const stillExhausted = await send('/api/v1/meta', 'GET', undefined, '192.0.2.10');
    expect([stillExhausted.status, stillExhausted.headers.get('retry-after')]).toEqual([429, '60']);
    clock.advance(60_000);
    expect((await send('/api/v1/meta', 'GET', undefined, '2001:db8:ffff::1')).status).toBe(200);
  }, 120_000);

  it('public reads answer 429 with the remaining Retry-After and admit exactly at the next minute', async () => {
    const { clock, send, calls } = await setup();
    for (let i = 0; i < 120; i++) expect((await send('/api/v1/meta')).status).toBe(200);
    const atStart = await send('/api/v1/meta');
    expect([atStart.status, atStart.headers.get('retry-after')]).toEqual([429, '60']);
    clock.advance(30_000);
    const halfway = await send('/api/v1/meta');
    expect([halfway.status, halfway.headers.get('retry-after')]).toEqual([429, '30']);
    clock.advance(29_999);
    const beforeBoundary = await send('/api/v1/meta');
    expect([beforeBoundary.status, beforeBoundary.headers.get('retry-after')]).toEqual([429, '1']);
    clock.advance(1);
    expect((await send('/api/v1/meta')).status).toBe(200);
    expect(calls).toHaveLength(121);
  });

  it('expires old LRU entries while preserving a recently touched key', () => {
    const clock = fixedClock();
    const rates = new FixedWindowSet(120, 60_000, () => clock.nowMs());
    for (let i = 0; i < 10_000; i++) rates.take(`ip:${i}`);
    clock.advance(30_000);
    rates.take('ip:0');
    expect(rates.size).toBe(10_000);
    clock.advance(30_000);
    rates.take('fresh');
    expect(rates.size).toBe(2);
    expect(rates.take('ip:0').allowed).toBe(true);
  });
});
