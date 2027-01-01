import { fixedClock } from '@atmusic/core/test-support/clock';
import { seededRandom } from '@atmusic/core/test-support/random';
import { describe, expect, it } from 'vitest';
import { FixedWindowSet } from '../../src/http/limits';
import type { RequestCtx, RouteDef } from '../../src/http/types';
import { createDispatcher } from '../../src/node/dispatch';

function setup() {
  const clock = fixedClock();
  const calls: string[] = [];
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
    context: (_request, info, requestId): RequestCtx => ({
      env: { LEXICON_PREFIX: '', NAMESPACE_OWNERSHIP_REF: '', NAMESPACE_PUBLICATION_REF: '' },
      index: {} as RequestCtx['index'],
      requestId,
      clock,
      cursorKey: {} as CryptoKey,
      clientIp: info.peer ?? '',
      app: {
        webWrites: {
          sessions: {
            lookupCookieHeader: (cookie: string | null) =>
              cookie === null ? null : { did: cookie.includes('alice') ? 'did:plc:alice' : cookie },
          },
        },
      } as unknown as RequestCtx['app'],
    }),
    log: { log: () => undefined },
  });
  const send = (path: string, method = 'GET', headers?: HeadersInit, peer = '192.0.2.1') =>
    dispatch(
      new Request(`https://music.example.test${path}`, {
        method,
        headers,
        ...(method === 'POST' ? { body: '{}' } : {}),
      }),
      { peer },
    );
  return { clock, calls, send };
}

describe('application fixed-window limits', () => {
  it('allows 120 public reads per trusted IP, refuses 121 with the exact window remainder, ignores spoofed forwarding headers, and rolls over exactly', async () => {
    const { clock, calls, send } = setup();
    for (let i = 0; i < 120; i++)
      expect((await send('/api/v1/meta', 'GET', { 'x-forwarded-for': `198.51.100.${i}` })).status).toBe(200);
    const refused = await send('/api/v1/meta', 'GET', { 'x-forwarded-for': '203.0.113.9' });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('60');
    expect(calls).toHaveLength(120);
    expect((await send('/api/v1/meta', 'GET', undefined, '192.0.2.2')).status).toBe(200);
    clock.advance(59_999);
    expect((await send('/api/v1/meta')).status).toBe(429);
    clock.advance(1);
    expect((await send('/api/v1/meta')).status).toBe(200);
  });

  it('shares 60 authenticated mutations across sessions by DID and keeps identities independent', async () => {
    const { calls, send } = setup();
    for (let i = 0; i < 60; i++)
      expect((await send('/api/v1/test/write', 'POST', { cookie: `did:plc:alice-${i}` })).status).toBe(200);
    expect((await send('/api/v1/test/write', 'POST', { cookie: 'alice-another-session' })).status).toBe(429);
    expect((await send('/api/v1/test/write', 'POST', { cookie: 'did:plc:bob' })).status).toBe(200);
    expect(calls).toHaveLength(61);
  });

  it('keeps the fixed-window map at 10,000 entries and expires idle keys', () => {
    const clock = fixedClock();
    const rates = new FixedWindowSet(120, 60_000, () => clock.nowMs());
    for (let i = 0; i < 10_001; i++) rates.take(`ip:${i}`);
    expect(rates.size).toBe(10_000);
    clock.advance(60_000);
    rates.take('fresh');
    expect(rates.size).toBe(1);
  });
});
