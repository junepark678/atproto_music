// `x-atmusic-session-did` (docs/planning/API.md "Whose answer it is"): the
// production composition answers every /api/v1 operation of api/openapi.yaml,
// and the header names the account whose session cookie authenticated the
// request and nothing else.

import { readFileSync } from 'node:fs';
import { SESSION_DID_HEADER } from '@atmusic/core/api-types';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ALICE, type Answer, closeWorlds, SESSION_COOKIE, startWorld, T0 } from '../journey/world';
import { TEST_PUBLIC_ORIGIN } from '../support/app';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});
afterEach(async () => {
  await closeWorlds();
  vi.useRealTimers();
});

interface Operation {
  id: string;
  method: string;
  path: string;
  cookie: boolean;
  csrf: boolean;
}

const openapi = JSON.parse(readFileSync(new URL('../../../../api/openapi.yaml', import.meta.url), 'utf8')) as {
  paths: Record<string, Record<string, { operationId: string; security: Array<Record<string, unknown>> }>>;
};
const PARAMS: Record<string, string> = {
  did: encodeURIComponent(ALICE),
  releaseMbid: '33333333-3333-4333-8333-333333333333',
};
const operations: Operation[] = Object.entries(openapi.paths)
  .filter(([path]) => path.startsWith('/api/v1/'))
  .flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, op]) => ({
      id: op.operationId,
      method: method.toUpperCase(),
      path: path.replace(/\{(\w+)\}/g, (_, name: string) => PARAMS[name] ?? 'missing'),
      cookie: op.security.some((s) => 'SessionCookie' in s),
      csrf: op.security.some((s) => 'CsrfToken' in s),
    })),
  );
const privateOperations = operations.filter((op) => op.cookie);
/** The only operation that reads the cookie when there is one and answers without it too. */
const OPTIONAL = 'user_now_playing';
const publicOperations = operations.filter((op) => !op.cookie && op.id !== OPTIONAL);

const named = (answer: Answer) => [answer.headers.get(SESSION_DID_HEADER), answer.headers.get('cache-control')];
const bodyOf = (op: Operation) => (op.method === 'GET' ? {} : { body: {} });

it('names the signed-in account on every answer of every session route, refusals included, and never on a 401', async () => {
  const { w, alice, bob } = await startWorld();
  const users = [await w.signIn(alice), await w.signIn(bob, { current: false })];
  expect(privateOperations.length).toBeGreaterThan(30);

  for (const op of privateOperations) {
    const anonymous = await w.send(op.method, op.path, {
      ...bodyOf(op),
      headers: { origin: TEST_PUBLIC_ORIGIN, cookie: `${SESSION_COOKIE}=${'A'.repeat(43)}` },
    });
    expect(anonymous.status, op.id).toBe(401);
    expect(anonymous.headers.has(SESSION_DID_HEADER), op.id).toBe(false);

    for (const as of users) {
      if (op.csrf) {
        const refused = await w.send(op.method, op.path, { as: { ...as, csrf: '0'.repeat(64) }, ...bodyOf(op) });
        expect(refused.status, op.id).toBe(403);
        expect(named(refused), op.id).toEqual([as.did, 'no-store']);
      }
      if (op.id === 'auth_logout' || op.id === 'account_disconnect') continue;
      const answer = await w.send(op.method, op.path, { as, ...bodyOf(op) });
      expect(answer.status, op.id).not.toBe(401);
      expect(named(answer), `${op.id} ${answer.status}`).toEqual([as.did, 'no-store']);
    }
  }

  const [asAlice, asBob] = users as [(typeof users)[0], (typeof users)[0]];
  const created = await w.send('POST', '/api/v1/account/app-passwords', { as: asAlice, body: { label: 'phone' } });
  expect(created.status).toBe(201);
  expect(named(created)).toEqual([ALICE, 'no-store']);
  const head = await w.send('HEAD', '/api/v1/account', { as: asAlice });
  expect([head.status, head.text]).toEqual([200, '']);
  expect(named(head)).toEqual([ALICE, 'no-store']);

  // Admitted, then signed out while its body is still arriving: the 401 names nobody.
  const body = new TransformStream<Uint8Array, Uint8Array>();
  const writer = body.writable.getWriter();
  const lookups = vi.spyOn(w.db, 'one');
  const late = w.fetchRaw('/api/v1/account/app-passwords', {
    method: 'POST',
    headers: {
      cookie: `${SESSION_COOKIE}=${asAlice.token}`,
      origin: TEST_PUBLIC_ORIGIN,
      'x-csrf-token': asAlice.csrf,
      'content-type': 'application/json',
    },
    body: body.readable,
    duplex: 'half',
  } as RequestInit);
  void writer.write(new TextEncoder().encode('{"label":'));
  await vi.waitFor(() => expect(lookups.mock.calls.some(([sql]) => sql.includes('web_sessions'))).toBe(true));

  // The answer that ends the session still names it; the next request has none.
  const out = await w.send('POST', '/api/v1/auth/logout', { as: asAlice });
  expect(out.status).toBe(204);
  expect(named(out)).toEqual([ALICE, 'no-store']);
  void writer.write(new TextEncoder().encode('"late"}'));
  void writer.close();
  const ended = await late;
  expect(ended.status).toBe(401);
  expect(ended.headers.has(SESSION_DID_HEADER)).toBe(false);
  const after = await w.send('GET', '/api/v1/account', { as: asAlice });
  expect(after.status).toBe(401);
  expect(after.headers.has(SESSION_DID_HEADER)).toBe(false);
  const disconnected = await w.send('DELETE', '/api/v1/account/connection', { as: asBob });
  expect(disconnected.status).toBe(204);
  expect(named(disconnected)).toEqual([asBob.did, 'no-store']);
});

it('names the account that is over its write limit', async () => {
  const { w, alice } = await startWorld();
  const as = await w.signIn(alice);
  const write = () => w.send('POST', '/api/v1/account/app-passwords', { as, body: {} });
  for (let i = 0; i < 60; i++) expect((await write()).status).toBe(422);
  const limited = await write();
  expect(limited.status).toBe(429);
  expect(named(limited)).toEqual([ALICE, 'no-store']);
});

it('names nobody on a public answer, whose caching a session cookie does not change', async () => {
  const { w, alice } = await startWorld();
  const as = await w.signIn(alice);
  const cookie = `${SESSION_COOKIE}=${as.token}`;

  for (const op of publicOperations) {
    const headers = { origin: TEST_PUBLIC_ORIGIN };
    const without = await w.send(op.method, op.path, { ...bodyOf(op), headers });
    const withCookie = await w.send(op.method, op.path, { ...bodyOf(op), headers: { ...headers, cookie } });
    expect(withCookie.status, op.id).toBe(without.status);
    expect(named(withCookie), op.id).toEqual([null, without.headers.get('cache-control')]);
    expect(named(without)[0], op.id).toBeNull();
  }

  const nowPlaying = `/api/v1/users/${PARAMS.did}/now-playing`;
  expect(named(await w.send('GET', nowPlaying))).toEqual([null, 'no-store']);
  expect(named(await w.send('GET', nowPlaying, { as }))).toEqual([ALICE, 'no-store']);

  // Without a DID in the path, this route answers before it reads the session; the follow routes read it first.
  const noDid = await w.send('GET', '/api/v1/users/not-a-did/now-playing', { as });
  expect([noDid.status, named(noDid)[0]]).toEqual([422, null]);
  for (const method of ['PUT', 'DELETE']) {
    const follow = await w.send(method, '/api/v1/follows/not-a-did', { as, body: {} });
    expect([method, follow.status, named(follow)]).toEqual([method, 422, [ALICE, 'no-store']]);
  }
});

it('names nobody on a protocol-credential answer, even beside a session cookie', async () => {
  const { w, alice } = await startWorld();
  const as = await w.signIn(alice);
  const cookie = `${SESSION_COOKIE}=${as.token}`;
  const issued = await w.send('POST', '/api/v1/account/listenbrainz-tokens', { as, body: { label: 'player' } });
  expect(issued.status).toBe(201);
  const { token } = issued.body as { token: string };

  const valid = await w.send('GET', '/1/validate-token', { headers: { cookie, authorization: `Token ${token}` } });
  expect(valid.body).toMatchObject({ valid: true });
  expect(valid.headers.has(SESSION_DID_HEADER)).toBe(false);
  const lastfm = await w.send('GET', '/2.0/?method=user.getRecentTracks&user=alice.test&format=json', {
    headers: { cookie },
  });
  expect(lastfm.headers.has(SESSION_DID_HEADER)).toBe(false);
});
