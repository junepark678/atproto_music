import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWriteIntent, forgetWriteIntents, writes } from '../../src/api/writes';
import type { Session } from '../../src/session/client';
import { signIn, stubServer } from '../cookie-session';

const session: Session = {
  did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
  handle: 'alice.test',
  username: 'alice',
  csrfToken: 'csrf',
  status: 'active',
  expiresAt: '2026-12-01T00:00:00Z',
};
afterEach(() => vi.unstubAllGlobals());

describe('server writes', () => {
  it('reuses one Idempotency-Key for a retried intent and receives Retry-After on rate limiting', async () => {
    const keys: string[] = [];
    let calls = 0;
    stubServer(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      calls++;
      keys.push(new Headers(init.headers).get('Idempotency-Key') ?? '');
      if (calls === 1)
        return Response.json(
          { error: { code: 'rate_limited', message: 'slow down', requestId: 'r1' } },
          { status: 429, headers: { 'retry-after': '30' } },
        );
      return Response.json(
        {
          operation: {
            id: 'op-1',
            kind: 'scrobble.create',
            origin: 'web',
            state: 'queued',
            attempts: 0,
            createdAt: '2026-01-15T12:00:00Z',
            updatedAt: '2026-01-15T12:00:00Z',
          },
        },
        { status: 202 },
      );
    });
    await signIn(session);
    const intent = createWriteIntent(session.did, 'same-scrobble-intent');
    const body = { artist: 'Artist', track: 'Track', listenedAt: '2026-01-15T12:00:00Z' };
    await expect(writes.scrobble(body, intent, session.did)).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
      retryAfterSeconds: 30,
    });
    await writes.scrobble(body, intent, session.did);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it('forgets the keys of one account, and the ones stored before keys named an account', () => {
    sessionStorage.clear();
    const other = `${session.did.slice(0, -1)}b` as const;
    createWriteIntent(session.did, 'follow:somebody');
    createWriteIntent(other, 'follow:somebody');
    sessionStorage.setItem('atmusic:write-intent:follow:did:plc:somebody', 'old');
    sessionStorage.setItem('atmusic:write-intent:delete:at%3A%2F%2Frecord', 'old');
    sessionStorage.setItem('atmusic:another-key', 'kept');
    forgetWriteIntents(session.did);
    expect(Object.keys(sessionStorage).sort()).toEqual([
      'atmusic:another-key',
      `atmusic:write-intent:${other}/follow:somebody`,
    ]);
    sessionStorage.clear();
  });
});
