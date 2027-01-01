// Current Node BFF → outbox → DPoP fixture PDS → verified drain → public feed.
// In-process integration evidence, deliberately not browser/live acceptance.
import { SUBSCRIBE_NSID } from '@atmusic/atproto/test-support/fake-jetstream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkResponse } from '../../acceptance/support/openapi';
import { ALICE, BOB, closeWorlds, SCROBBLE, type Signed, startWorld, T0 } from './world';

interface Listen {
  uri: string;
  cid: string;
  did: string;
  artist: string;
  track: string;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});
afterEach(async () => {
  await closeWorlds();
  vi.useRealTimers();
});

it('queued and published-but-unverified follows are excluded from following feed; verified follow includes Bob and global feed never changes', async () => {
  const { w, alice, bob } = await startWorld();
  const owner = await w.signIn(alice);
  const subject = await w.signIn(bob, { current: false });
  const posted = await w.send('POST', '/api/v1/scrobbles', {
    as: subject,
    body: { artist: 'Björk', track: 'Jóga', listenedAt: '2026-01-15T11:58:00Z' },
    headers: { 'idempotency-key': 'follow-feed-bob' },
  });
  expect(posted.status).toBe(202);
  await w.until(() => w.count('scrobbles', 'did = ?', bob.did) === 1);
  const remote = await bob.repo.list(SCROBBLE);
  expect(remote).toHaveLength(1);
  const uri = `at://${bob.did}/${SCROBBLE}/${remote[0]!.rkey}`;
  const feed = async (scope: 'global' | 'following') => {
    const res = await w.send('GET', `/api/v1/feed?scope=${scope}&viewer=${alice.did}`);
    expect(res.status).toBe(200);
    expect(checkResponse('GET', '/api/v1/feed', res)).toBe('valid');
    return (res.body as { items: Array<{ uri: string; cid: string; did: string }> }).items;
  };
  const global = await feed('global');
  expect(global.map((r) => r.uri)).toEqual([uri]);
  expect(await feed('following')).toEqual([]);
  const path = `/api/v1/follows/${bob.did}`;
  const self = await w.send('PUT', `/api/v1/follows/${alice.did}`, { as: owner });
  expect(self.status).toBe(422);
  const enqueue = async (method: 'PUT' | 'DELETE') => {
    const res = await w.send(method, path, { as: owner });
    expect(res.status).toBe(202);
    expect(checkResponse(method, '/api/v1/follows/{did}', res)).toBe('valid');
    return (res.body as { operation: { id: string; state: string } }).operation;
  };
  const queued = await enqueue('PUT');
  expect(queued.state).toBe('queued');
  expect((await enqueue('PUT')).id).toBe(queued.id);
  expect(w.count('follows')).toBe(0);
  expect(await feed('following')).toEqual([]);
  expect(await feed('global')).toEqual(global);

  // Only the extension lane: the remote write is acknowledged, but no proof
  // has run. A succeeded Operation is not an indexed edge.
  await w.pump({ core: false });
  const status = await w.send('GET', `/api/v1/operations/${queued.id}`, { as: owner });
  expect(status.body).toMatchObject({ id: queued.id, state: 'succeeded', attempts: 1 });
  expect(w.count('follows')).toBe(0);
  expect(await feed('following')).toEqual([]);
  expect(await feed('global')).toEqual(global);

  const proofCalls = w.pds.calls.count({ nsid: 'com.atproto.sync.getRecord', status: 200 });
  await w.until(() => w.count('follows', 'actor = ? AND subject = ?', alice.did, bob.did) === 1);
  expect(w.pds.calls.count({ nsid: 'com.atproto.sync.getRecord', status: 200 })).toBeGreaterThan(proofCalls);
  expect(await feed('following')).toEqual(global);
  expect((await enqueue('PUT')).id).toBe(queued.id);
  expect(w.count('operations', "kind = 'follow.put'")).toBe(1);

  // A different client can remove a confirmed edge. The old succeeded
  // receipt must not suppress a new intent after that contrary proof.
  w.advance(1_000);
  const followCollection = 'org.example.music.follow';
  const [onPds] = await alice.repo.list(followCollection);
  const externalDelete = await alice.repo.delete(followCollection, onPds!.rkey);
  w.jetstream.appendCommit(externalDelete);
  await w.until(() => w.count('follows', 'actor = ? AND subject = ?', alice.did, bob.did) === 0);
  expect(await feed('following')).toEqual([]);
  const restored = await enqueue('PUT');
  expect(restored.id).not.toBe(queued.id);
  await w.until(() => w.count('follows', 'actor = ? AND subject = ?', alice.did, bob.did) === 1);
  expect(await feed('following')).toEqual(global);

  const deleted = await enqueue('DELETE');
  expect(deleted.id).not.toBe(queued.id);
  expect((await enqueue('DELETE')).id).toBe(deleted.id);
  await w.until(() => w.count('follows', 'actor = ? AND subject = ?', alice.did, bob.did) === 0);
  expect(await feed('following')).toEqual([]);
  expect(await feed('global')).toEqual(global);
  w.advance(1_000);
  const externalFollow = await alice.repo.put(followCollection, 'other-client-follow', {
    $type: followCollection,
    subject: bob.did,
    createdAt: new Date(w.clock.nowMs()).toISOString(),
  });
  w.jetstream.appendCommit(externalFollow);
  await w.until(() => w.count('follows', 'actor = ? AND subject = ?', alice.did, bob.did) === 1);
  const removeExternal = await enqueue('DELETE');
  expect(removeExternal.id).not.toBe(deleted.id);
  await w.until(() => w.count('follows', 'actor = ? AND subject = ?', alice.did, bob.did) === 0);
  expect(await feed('following')).toEqual([]);
  expect(await feed('global')).toEqual(global);
}, 60_000);

it('public_lists: followers and following hold the confirmed Alice edge while Carol → Bob is queued or published but unverified', async () => {
  const carolDid = 'did:plc:carolcarolcarolcarolcaro';
  const { w, alice, bob } = await startWorld({ env: { ATMUSIC_SIGNIN_DIDS: `${ALICE},${BOB},${carolDid}` } });
  const carol = await w.addUser('carol', carolDid);
  const follow = async (as: Signed) => {
    const res = await w.send('PUT', `/api/v1/follows/${bob.did}`, { as });
    expect(res.status).toBe(202);
    return (res.body as { operation: { id: string } }).operation.id;
  };
  const list = async (did: string, direction: 'followers' | 'following') => {
    const res = await w.send('GET', `/api/v1/users/${did}/${direction}`);
    expect(res.status).toBe(200);
    expect(checkResponse('GET', `/api/v1/users/{did}/${direction}`, res)).toBe('valid');
    return (res.body as { items: unknown[] }).items;
  };
  await follow(await w.signIn(alice));
  await w.until(() => w.count('follows', 'actor = ? AND subject = ?', alice.did, bob.did) === 1);
  const followers = await list(bob.did, 'followers');
  const following = await list(alice.did, 'following');
  expect(followers).toMatchObject([{ actor: alice.did, subject: bob.did }]);
  expect(following).toEqual(followers);

  // Carol is an active account before she follows, so only the missing proof can hide her edge.
  const signedCarol = await w.signIn(carol, { current: false });
  await w.until(() => w.count('users', 'did = ? AND active = 1', carol.did) === 1, { stepMs: 60_000 });
  const pending = await follow(signedCarol);
  expect(w.count('operations', 'id = ? AND state = ?', pending, 'queued')).toBe(1);
  expect(await list(bob.did, 'followers')).toEqual(followers);
  expect(await list(alice.did, 'following')).toEqual(following);

  // The PDS has Carol's record, but no proof has run.
  await w.pump({ core: false });
  expect(w.count('operations', 'id = ? AND state = ?', pending, 'succeeded')).toBe(1);
  expect(await list(bob.did, 'followers')).toEqual(followers);
  expect(await list(alice.did, 'following')).toEqual(following);

  await w.until(() => w.count('follows', 'actor = ? AND subject = ?', carol.did, bob.did) === 1);
  expect(await list(bob.did, 'followers')).toHaveLength(2);
}, 60_000);

it('upstream_offline: with the PDS and Jetstream down, a write stays queued with bounded requests, health is 200 and the feed says stale', async () => {
  const { w, alice } = await startWorld();
  const owner = await w.signIn(alice);
  const existing = await w.send('POST', '/api/v1/scrobbles', {
    as: owner,
    body: { artist: 'Björk', track: 'Old data', listenedAt: '2026-01-15T11:57:00Z' },
    headers: { 'idempotency-key': 'upstream-offline-existing' },
  });
  expect(existing.status).toBe(202);
  await w.until(() => w.count('scrobbles', 'did = ?', alice.did) === 1);
  const beforeFeed = await w.send('GET', '/api/v1/feed?scope=global');
  expect(beforeFeed.status).toBe(200);
  const old = (beforeFeed.body as { items: Listen[] }).items;
  expect(old).toMatchObject([{ did: alice.did, artist: 'Björk', track: 'Old data' }]);

  const down = { kind: 'status', status: 503, error: 'UpstreamUnavailable', message: 'offline' } as const;
  w.pds.fail({}, down, Number.POSITIVE_INFINITY);
  w.jetstream.faults.add({ nsid: SUBSCRIBE_NSID }, down, Number.POSITIVE_INFINITY);
  for (const c of w.jetstream.live()) c.close(1011, 'fixture outage');
  await w.pump();
  expect(w.db.one<{ connected: number }>("SELECT connected FROM ingest_checkpoint WHERE stream = 'jetstream'")).toEqual(
    { connected: 0 },
  );

  const pdsCalls = w.pds.calls.entries.length;
  const jetstreamCalls = w.jetstream.calls.entries.length;
  const accepted = await w.send('POST', '/api/v1/scrobbles', {
    as: owner,
    body: { artist: 'Björk', track: 'Unison', listenedAt: '2026-01-15T11:58:00Z' },
    headers: { 'idempotency-key': 'upstream-offline-write' },
  });
  expect(accepted.status).toBe(202);
  const { id } = (accepted.body as { operation: { id: string } }).operation;
  expect(w.count('operations', 'id = ? AND state = ?', id, 'queued')).toBe(1);
  const sent = () => [w.pds.calls.entries.length - pdsCalls, w.jetstream.calls.entries.length - jetstreamCalls];
  const rounds = 12;
  for (let i = 0; i < rounds; i++) {
    await w.pump();
    // Running again before any delay has passed sends nothing to either upstream.
    const before = sent();
    await w.pump();
    expect(sent()).toEqual(before);
    w.advance(30_000);
  }

  // Six minutes of outage: the write is kept, and backoff sends fewer requests than there were rounds.
  expect(w.count('operations', 'id = ? AND state = ?', id, 'queued')).toBe(1);
  const writes = w.pds.calls.entries.slice(pdsCalls);
  expect(writes.map((c) => c.nsid)).toEqual(writes.map(() => 'com.atproto.repo.createRecord'));
  for (const requests of sent()) {
    expect(requests).toBeGreaterThan(1);
    expect(requests).toBeLessThan(rounds);
  }

  expect(await w.send('GET', '/health/live')).toMatchObject({ status: 200, body: { status: 'live' } });
  expect(await w.send('GET', '/health/ready')).toMatchObject({ status: 200, body: { status: 'ready' } });
  const meta = await w.send('GET', '/api/v1/meta');
  expect(meta.status).toBe(200);
  expect(meta.body).toMatchObject({ indexing: { state: 'stale', caughtUp: false } });
  const feed = await w.send('GET', '/api/v1/feed?scope=global');
  expect(feed.status).toBe(200);
  expect(checkResponse('GET', '/api/v1/feed', feed)).toBe('valid');
  expect(feed.body).toMatchObject({ indexing: { state: 'stale', caughtUp: false } });
  expect((feed.body as { items: Listen[] }).items).toEqual(old);
  const historyItems = async () => {
    const history = await w.send('GET', `/api/v1/users/${alice.did}/scrobbles?limit=10`);
    expect(history.status).toBe(200);
    return (history.body as { items: Listen[] }).items;
  };
  const [kept, ...rest] = await historyItems();
  expect(rest).toEqual([]);
  expect(kept).toMatchObject({ uri: old[0]!.uri, cid: old[0]!.cid, track: 'Old data' });

  w.pds.faults.clear();
  w.jetstream.faults.clear();
  await w.until(() => w.count('operations', 'id = ? AND state = ?', id, 'succeeded') === 1);
  await w.until(() => w.count('scrobbles', 'track = ?', 'Unison') === 1);
  const recoveredFeed = await w.send('GET', '/api/v1/feed?scope=global');
  expect(recoveredFeed.status).toBe(200);
  // Exactly the two listens: the one sent after the outage, then the older one unchanged.
  const recovered = (recoveredFeed.body as { items: Listen[] }).items;
  expect(recovered).toHaveLength(2);
  expect(recovered[0]).toMatchObject({ did: alice.did, artist: 'Björk', track: 'Unison' });
  expect(recovered[1]).toEqual(old[0]);
  const history = await historyItems();
  expect(history.map((item) => item.uri)).toEqual(recovered.map((item) => item.uri));
  expect(history[1]).toEqual(kept);
  expect(w.pds.calls.count({ nsid: 'com.atproto.repo.createRecord', status: 200 })).toBe(2);
}, 60_000);
