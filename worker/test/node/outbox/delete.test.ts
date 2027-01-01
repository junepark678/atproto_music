// Scrobble deletes, cancellation and removal on the server (ADR 0005 §5.8,
// §7.5 library.removeScrobble; ADR 0004 §5.2 step 5; N2-05; ports
// web/test/outbox/delete.test.ts, cases M3.3.1/pending_create_delete and
// M3.3.2/create_in_flight).

import { trackKey } from '@atmusic/core/music-key';
import { fromMs, toStorage } from '@atmusic/core/timestamp';
import { expect, it } from 'vitest';
import type { Db } from '../../../src/do/db';
import { visibleScrobblesFrom } from '../../../src/do/read/visibility';
import { applyRecordProof } from '../../../src/do/write/apply-record';
import { projectionListenKey } from '../../../src/forward/projection';
import { enqueueScrobbleDelete, removeScrobbleCreate } from '../../../src/outbox/delete-ops';
import { acceptListens } from '../../../src/outbox/ingress';
import { cancelUnsent, predecessorRows } from '../../../src/outbox/operations';
import { isListenTombstoned } from '../../../src/sync/tombstones';
import { proofAt } from '../../write/support';
import {
  CREATE,
  DELETE,
  GET,
  type Harness,
  HEAD,
  listenInput,
  PREFIX,
  remoteRecord,
  SCROBBLE,
  T0,
  withHarness,
  zeroJitter,
} from './support';

function count(db: Db, table: string, where = '1', ...params: string[]): number {
  return db.one<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, ...params)!.n;
}

/** What the verify drain leaves for an indexed record (the proof's CID). */
function indexRecordState(h: Harness, rkey: string, cid: string): string {
  const uri = `at://${h.alice}/${SCROBBLE}/${rkey}`;
  h.db.run(
    `INSERT INTO record_state(uri, did, collection, revision, cid, state, verified_at) VALUES (?, ?, ?, ?, ?, 'present', ?)`,
    uri,
    h.alice,
    SCROBBLE,
    '3lbkzzzzzzz22',
    cid,
    toStorage(fromMs(T0)),
  );
  return uri;
}

/** Ingestion proves Alice's record on her PDS and projects it. */
async function indexFromPds(h: Harness, rkey: string): Promise<void> {
  const proof = await proofAt(h.kit.repos.Alice, SCROBBLE, rkey);
  const now = fromMs(h.kit.clock.nowMs());
  const applied = h.db.tx(() => applyRecordProof(h.db, proof, { prefix: PREFIX, receiptNs: now, nowNs: now }));
  expect(applied.outcome).toBe('applied');
}

/** The scrobbles every public reader sees. */
function publicUris(h: Harness): string[] {
  return h.db.all<{ uri: string }>(`SELECT s.uri FROM ${visibleScrobblesFrom()} ORDER BY s.uri`).map((r) => r.uri);
}

function scrobble(listenedAt: string, track = 'Hyperballad') {
  return { $type: SCROBBLE, artist: 'Björk', track, listenedAt, createdAt: '2026-01-15T11:00:00Z' };
}

it('queues a ListenBrainz delete in the indexed API deletion transaction only after a sent forward', async () => {
  await withHarness(async (h) => {
    h.seedUser(h.alice);
    const linkId = h.link(h.alice, 'listenbrainz');
    const uri = indexRecordState(h, '3kdeletemusic001', 'bafydeletecid');
    const listenedAt = toStorage(fromMs(Date.parse('2026-01-15T10:00:00Z')));
    const [artistKey, trackKeyValue] = trackKey('Björk', 'Hyperballad');
    h.db.run(
      `INSERT INTO scrobbles(uri,cid,did,rkey,revision,artist,track,album,listened_at,created_at,indexed_at,artist_key,track_key,album_key)
      VALUES(?,?,?,?,?,'Björk','Hyperballad',NULL,?,?,? ,?,?,NULL)`,
      uri,
      'bafydeletecid',
      h.alice,
      '3kdeletemusic001',
      '3lbkzzzzzzz22',
      listenedAt,
      listenedAt,
      listenedAt,
      artistKey,
      trackKeyValue,
    );
    const identityKey = projectionListenKey(h.alice, listenedAt, artistKey, trackKeyValue);
    h.db.run(
      `INSERT INTO forward_outbox(id,link_id,did,kind,dedupe_key,payload_json,state,attempts,due_at,created_at_ms,updated_at_ms,generation)
      VALUES('sent-row',?,?, 'scrobble', ?, '{}','sent',1,?,?,?,1)`,
      linkId,
      h.alice,
      identityKey,
      T0,
      T0,
      T0,
    );

    const first = enqueueScrobbleDelete(h.m, { did: h.alice, uri, origin: 'web' });
    expect(h.op(first.id).kind).toBe('scrobble.delete');
    expect(isListenTombstoned(h.db, h.alice, Math.floor(Date.parse(listenedAt) / 1000), artistKey, trackKeyValue)).toBe(
      true,
    );
    expect(
      h.db.all(`SELECT link_id,generation,did,identity_key,listened_at,artist_key,track_key,artist,track,state
      FROM listenbrainz_deletes`),
    ).toEqual([
      {
        link_id: linkId,
        generation: 1,
        did: h.alice,
        identity_key: identityKey,
        listened_at: Math.floor(Date.parse(listenedAt) / 1000),
        artist_key: artistKey,
        track_key: trackKeyValue,
        artist: 'Björk',
        track: 'Hyperballad',
        state: 'queued',
      },
    ]);
    enqueueScrobbleDelete(h.m, { did: h.alice, uri, origin: 'web' });
    expect(count(h.db, 'listenbrainz_deletes')).toBe(1);
    // A later indexed incarnation with the same canonical listen identity is
    // a distinct remote deletion event. The API/Jetstream echo for the first
    // CID remains deduped, while a recreated row must be eligible again.
    h.db.run('UPDATE scrobbles SET cid=? WHERE uri=?', 'bafydeletecid2', uri);
    enqueueScrobbleDelete(h.m, { did: h.alice, uri, origin: 'web' });
    expect(
      h.db.all<{ event_key: string }>('SELECT event_key FROM listenbrainz_deletes ORDER BY event_key'),
    ).toHaveLength(2);
    const unsentUri = indexRecordState(h, '3kunsentmusic01', 'bafyunsentcid');
    h.db.run(
      `INSERT INTO scrobbles(uri,cid,did,rkey,revision,artist,track,album,listened_at,created_at,indexed_at,artist_key,track_key,album_key)
      VALUES(?,?,?,?,?,'Björk','Unsent song',NULL,?,?,? ,?,?,NULL)`,
      unsentUri,
      'bafyunsentcid',
      h.alice,
      '3kunsentmusic01',
      '3lbkzzzzzzz22',
      listenedAt,
      listenedAt,
      listenedAt,
      ...trackKey('Björk', 'Unsent song'),
    );
    enqueueScrobbleDelete(h.m, { did: h.alice, uri: unsentUri, origin: 'web' });
    expect(count(h.db, 'listenbrainz_deletes')).toBe(2);
  });
});

it('records an eligible Last.fm delivery as unsupported without creating egress work', async () => {
  await withHarness(async (h) => {
    h.seedUser(h.alice);
    const linkId = h.link(h.alice, 'lastfm');
    const uri = indexRecordState(h, '3klastfmdel001', 'bafylastfmdelcid');
    const listenedAt = toStorage(fromMs(Date.parse('2026-01-15T10:00:00Z')));
    const [artistKey, trackKeyValue] = trackKey('Björk', 'Hyperballad');
    h.db.run(
      `INSERT INTO scrobbles(uri,cid,did,rkey,revision,artist,track,album,listened_at,created_at,indexed_at,artist_key,track_key,album_key)
      VALUES(?,?,?,?,?,'Björk','Hyperballad',NULL,?,?,? ,?,?,NULL)`,
      uri,
      'bafylastfmdelcid',
      h.alice,
      '3klastfmdel001',
      '3lbkzzzzzzz22',
      listenedAt,
      listenedAt,
      listenedAt,
      artistKey,
      trackKeyValue,
    );
    const identityKey = projectionListenKey(h.alice, listenedAt, artistKey, trackKeyValue);
    h.db.run(
      `INSERT INTO forward_outbox(id,link_id,did,kind,dedupe_key,payload_json,state,attempts,due_at,created_at_ms,updated_at_ms,generation)
      VALUES('sent-lastfm-row',?,?, 'scrobble', ?, '{}','sent',1,?,?,?,1)`,
      linkId,
      h.alice,
      identityKey,
      T0,
      T0,
      T0,
    );

    enqueueScrobbleDelete(h.m, { did: h.alice, uri, origin: 'web' });

    expect(h.db.all('SELECT state,source_path FROM listenbrainz_deletes')).toEqual([
      { state: 'unsupported', source_path: 'api' },
    ]);
  });
});

async function accept(h: Harness, i: number) {
  const r = await acceptListens(h.m, {
    did: h.alice,
    origin: 'lastfm',
    listens: [{ input: listenInput(i) }],
    receiptMs: h.kit.clock.nowMs(),
  });
  const first = r.results[0];
  if (first?.status !== 'accepted' || first.operationId === null) throw new Error('not accepted');
  return h.op(first.operationId);
}

it('delete uses swapRecord from record_state; InvalidSwap re-fetches and reconciles; a delete behind a pending create waits for it', async () => {
  await withHarness(
    async (h) => {
      h.seedUser(h.alice);
      // 1. An indexed record: swapRecord is record_state's CID, with no lookup first.
      const put1 = await h.kit.externalPut('Alice', SCROBBLE, '3kaaaaaaaaa22', scrobble('2026-01-15T10:00:00Z'));
      const uri1 = indexRecordState(h, '3kaaaaaaaaa22', put1.ops[0]!.cid!);
      const versionBeforeDelete = h.db.one<{ v: number }>(
        'SELECT stats_version AS v FROM users WHERE did = ?',
        h.alice,
      )!.v;
      const d1 = enqueueScrobbleDelete(h.m, { did: h.alice, uri: uri1, origin: 'web' });
      expect(h.db.one<{ v: number }>('SELECT stats_version AS v FROM users WHERE did = ?', h.alice)!.v).toBe(
        versionBeforeDelete + 1,
      );
      await h.runUntilIdle();
      // The repository head first, then the delete fenced by it (swapCommit).
      expect(h.writers.sent.map((s) => [s.nsid, s.status])).toEqual([
        [HEAD, 200],
        [DELETE, 200],
      ]);
      expect(h.writers.sent[1]!.body).toEqual({
        repo: h.alice,
        collection: SCROBBLE,
        rkey: '3kaaaaaaaaa22',
        swapCommit: put1.cid,
        swapRecord: put1.ops[0]!.cid,
      });
      expect(h.op(d1.id)).toMatchObject({
        state: 'succeeded',
        attempts: 1,
        swap_cid: put1.ops[0]!.cid,
        result_uri: uri1,
      });
      expect(await remoteRecord(h.kit, 'Alice', SCROBBLE, '3kaaaaaaaaa22')).toBeNull();
      // The deletion is hinted (source notify), so the drain verifies the absence.
      expect(h.db.all('SELECT uri, source FROM hints')).toEqual([{ uri: uri1, source: 'notify' }]);

      // 2. Another client changed the record after it was indexed: InvalidSwap,
      //    re-fetch, retry with the CID the PDS now reports.
      const putOld = await h.kit.externalPut('Alice', SCROBBLE, '3kbbbbbbbbb22', scrobble('2026-01-15T10:05:00Z'));
      const uri2 = indexRecordState(h, '3kbbbbbbbbb22', putOld.ops[0]!.cid!);
      const putNew = await h.kit.externalPut(
        'Alice',
        SCROBBLE,
        '3kbbbbbbbbb22',
        scrobble('2026-01-15T10:05:00Z', 'Edited'),
      );
      const d2 = enqueueScrobbleDelete(h.m, { did: h.alice, uri: uri2, origin: 'web' });
      const mark = h.writers.sent.length;
      await h.run();
      expect(h.writers.sent.slice(mark).map((s) => [s.nsid, s.status, s.body?.swapRecord])).toEqual([
        [HEAD, 200, undefined],
        [DELETE, 400, putOld.ops[0]!.cid],
        // The read after InvalidSwap is ordered by a head read before it.
        [HEAD, 200, undefined],
        [GET, 200, undefined],
      ]);
      expect(h.op(d2.id)).toMatchObject({
        state: 'queued',
        attempts: 1,
        last_error: 'repository_changed',
        swap_cid: putNew.ops[0]!.cid,
        due_at: h.kit.clock.nowMs() + 1_000,
      });
      h.kit.clock.advance(1_000);
      await h.runUntilIdle();
      expect(h.writers.sent.slice(mark + 4).map((s) => [s.nsid, s.status, s.body?.swapRecord])).toEqual([
        [HEAD, 200, undefined],
        [DELETE, 200, putNew.ops[0]!.cid],
      ]);
      expect(h.op(d2.id)).toMatchObject({ state: 'succeeded', attempts: 2 });
      expect(await remoteRecord(h.kit, 'Alice', SCROBBLE, '3kbbbbbbbbb22')).toBeNull();

      // 3. A delete behind a create that has not landed yet waits for it.
      h.kit.pds.Alice.serverError(CREATE, 503, 1);
      const create = await accept(h, 0);
      const d3 = enqueueScrobbleDelete(h.m, {
        did: h.alice,
        uri: `at://${h.alice}/${SCROBBLE}/${create.rkey}`,
        origin: 'lastfm',
      });
      expect(predecessorRows(h.db, d3.id).map((p) => p.id)).toEqual([create.id]);
      const mark3 = h.writers.sent.length;
      const first = await h.run();
      expect(h.writers.sent.slice(mark3).map((s) => [s.nsid, s.status])).toEqual([[CREATE, 503]]);
      expect(h.op(d3.id)).toMatchObject({ state: 'queued', attempts: 0 });
      // The delete is not due to run before its create: the next run is the create's retry.
      expect(first.nextDueMs).toBe(h.op(create.id).due_at);
      h.kit.clock.advance(1_000);
      await h.runUntilIdle();
      const created = h.op(create.id);
      expect(h.writers.sent.slice(mark3).map((s) => [s.nsid, s.status])).toEqual([
        [CREATE, 503],
        [CREATE, 200],
        [HEAD, 200],
        [DELETE, 200],
      ]);
      // swapRecord is the CID our create published (nothing indexed yet).
      expect(h.writers.sent.at(-1)!.body?.swapRecord).toBe(created.result_cid);
      expect(h.op(d3.id)).toMatchObject({ state: 'succeeded', attempts: 1, swap_cid: created.result_cid });
      expect(await remoteRecord(h.kit, 'Alice', SCROBBLE, create.rkey!)).toBeNull();
    },
    { random: zeroJitter() },
  );
});

it('deleting an already absent record succeeds repeatedly and never exposes a public row', async () => {
  await withHarness(async (h) => {
    h.seedUser(h.alice);
    const rkey = '3kalreadyabsent01';
    const uri = `at://${h.alice}/${SCROBBLE}/${rkey}`;
    await h.kit.createRecord('Alice', SCROBBLE, rkey, scrobble('2026-01-15T10:00:00Z'));
    await indexFromPds(h, rkey);
    expect(publicUris(h)).toEqual([uri]);

    // Another client deletes it. The index still holds the record, so our delete is sent and refused.
    await h.kit.deleteRecord('Alice', SCROBBLE, rkey);
    h.kit.pds.Alice.fail(
      { nsid: DELETE },
      { kind: 'status', status: 400, error: 'RecordNotFound', message: 'gone' },
      Number.POSITIVE_INFINITY,
    );
    const ids: string[] = [];
    for (const refused of [[400], [400, 400]]) {
      const del = enqueueScrobbleDelete(h.m, { did: h.alice, uri, origin: 'web' });
      ids.push(del.id);
      await h.runUntilIdle();
      expect(h.op(del.id)).toMatchObject({ state: 'succeeded', attempts: 1 });
      expect(h.writers.sent.filter((s) => s.nsid === DELETE).map((s) => s.status)).toEqual(refused);
      expect(await remoteRecord(h.kit, 'Alice', SCROBBLE, rkey)).toBeNull();
      expect(publicUris(h)).toEqual([]);
    }
    expect(new Set(ids).size).toBe(2);
  });
});

it('cancelling an unsent delete intent invalidates the public statistics version', async () => {
  await withHarness(async (h) => {
    h.seedUser(h.alice);
    h.account(h.alice);
    const uri = `at://${h.alice}/${SCROBBLE}/3kcanceldelete001`;
    const before = h.db.one<{ v: number }>('SELECT stats_version AS v FROM users WHERE did = ?', h.alice)!.v;
    const del = enqueueScrobbleDelete(h.m, { did: h.alice, uri, origin: 'web' });
    expect(h.db.one<{ v: number }>('SELECT stats_version AS v FROM users WHERE did = ?', h.alice)!.v).toBe(before + 1);
    expect(cancelUnsent(h.db, del.id, h.kit.clock.nowMs())).toBe(true);
    expect(h.op(del.id).state).toBe('cancelled');
    expect(h.db.one<{ v: number }>('SELECT stats_version AS v FROM users WHERE did = ?', h.alice)!.v).toBe(before + 2);
    expect(h.writers.sent).toEqual([]);
  });
});

it('a still-queued create cancelled at removal sends nothing to the PDS and deletes its listen key and unsent forward rows; a running create gets a delete chained after it', async () => {
  await withHarness(async (h) => {
    h.seedUser(h.alice);
    h.account(h.alice);
    h.link(h.alice, 'lastfm');
    h.link(h.alice, 'listenbrainz');
    let kicks = 0;
    const kick = () => {
      kicks += 1;
    };

    // A queued create, never sent: cancelled.
    const queued = await accept(h, 0);
    const pendingRecord = JSON.parse(queued.record_json!) as { artist: string; track: string; listenedAt: string };
    const [artistKey, trackKeyValue] = trackKey(pendingRecord.artist, pendingRecord.track);
    const listenSecond = Math.floor(Date.parse(pendingRecord.listenedAt) / 1000);
    const key = h.db.one<{ k: string }>('SELECT dedupe_key AS k FROM listen_keys WHERE operation_id = ?', queued.id)!.k;
    expect(count(h.db, 'forward_outbox', 'dedupe_key = ?', key)).toBe(2);
    const removed = removeScrobbleCreate(h.m, { did: h.alice, operationId: queued.id, origin: 'lastfm', kick });
    expect(removed).toMatchObject({ status: 'cancelled', operation: { id: queued.id, state: 'cancelled' } });
    expect(isListenTombstoned(h.db, h.alice, listenSecond, artistKey, trackKeyValue)).toBe(true);
    h.db.run('DELETE FROM operations WHERE id=?', queued.id);
    expect(isListenTombstoned(h.db, h.alice, listenSecond, artistKey, trackKeyValue)).toBe(true);
    expect(count(h.db, 'listen_keys', 'did = ?', h.alice)).toBe(0);
    expect(count(h.db, 'forward_outbox')).toBe(0);
    expect(await h.run()).toMatchObject({ attempted: 0, nextDueMs: null });
    expect(h.writers.sent).toEqual([]);
    expect(h.kit.pds.Alice.count()).toBe(0);
    // Another DID cannot remove it, and a deliberate re-scrobble is accepted again as new.
    expect(removeScrobbleCreate(h.m, { did: h.bob, operationId: queued.id, origin: 'lastfm' })).toEqual({
      status: 'not_found',
    });
    const again = await accept(h, 0);
    expect(again.id).not.toBe(queued.id);
    expect(count(h.db, 'listen_keys', 'did = ?', h.alice)).toBe(1);

    // A create whose request is in flight: a delete is chained after it.
    const paused = h.writers.pauseOn(CREATE);
    const running = h.run();
    await paused.reached;
    expect(h.op(again.id)).toMatchObject({ state: 'running', attempts: 1 });
    const chained = removeScrobbleCreate(h.m, { did: h.alice, operationId: again.id, origin: 'lastfm', kick });
    if (chained.status !== 'delete_chained') throw new Error(`unexpected ${chained.status}`);
    expect(chained.delete).toMatchObject({ kind: 'scrobble.delete', rkey: again.rkey, state: 'queued' });
    expect(predecessorRows(h.db, chained.delete.id).map((p) => p.id)).toEqual([again.id]);
    // The running create keeps its listen key and forward rows (the listen did happen).
    expect(count(h.db, 'forward_outbox')).toBe(2);
    // The create is on the PDS and ingestion proves it before its acknowledgement: projected, never public.
    const hidden = () => {
      expect(count(h.db, 'scrobbles', 'uri = ?', `at://${h.alice}/${SCROBBLE}/${again.rkey}`)).toBe(1);
      expect(publicUris(h)).toEqual([]);
      expect(count(h.db, 'linked_pull_tombstones', 'identity_key = ?', `pending-single:${again.id}`)).toBe(1);
    };
    await indexFromPds(h, again.rkey!);
    hidden();
    paused.release();
    await running;
    hidden();
    expect(h.op(chained.delete.id).state).toBe('queued');
    await h.runUntilIdle();
    const created = h.op(again.id);
    expect(created.state).toBe('succeeded');
    expect(h.writers.order()).toEqual([CREATE, HEAD, DELETE]);
    expect(h.writers.sent.at(-1)!.body).toMatchObject({ rkey: again.rkey, swapRecord: created.result_cid });
    expect(h.op(chained.delete.id)).toMatchObject({ state: 'succeeded', attempts: 1 });
    expect(await remoteRecord(h.kit, 'Alice', SCROBBLE, again.rkey!)).toBeNull();
    expect(kicks).toBe(2);
  });
});

it('delete behind an unsent or in-flight create runs after it and leaves no record on the fake PDS', async () => {
  await withHarness(async (h) => {
    const create = await accept(h, 3);
    const del = enqueueScrobbleDelete(h.m, {
      did: h.alice,
      uri: `at://${h.alice}/${SCROBBLE}/${create.rkey}`,
      origin: 'web',
    });
    await h.runUntilIdle();
    expect(h.writers.order()).toEqual([CREATE, HEAD, DELETE]);
    expect([h.op(create.id).state, h.op(del.id).state]).toEqual(['succeeded', 'succeeded']);
    expect(await remoteRecord(h.kit, 'Alice', SCROBBLE, create.rkey!)).toBeNull();
  });
});

it('confirmed deletion discards only the matching succeeded create payload; durable identity and listen dedupe survive restart, failed deletion retains recovery data', async () => {
  await withHarness(async (h) => {
    const a = await accept(h, 0);
    const b = await accept(h, 1);
    await h.runUntilIdle();
    const original = h.op(a.id);
    const uri = `at://${h.alice}/${SCROBBLE}/${a.rkey}`;
    const del = enqueueScrobbleDelete(h.m, { did: h.alice, uri, origin: 'web' });
    h.kit.pds.Alice.fail(
      { nsid: DELETE },
      { kind: 'status', status: 400, error: 'InvalidRecord', message: 'invalid' },
      1,
    );
    await h.runUntilIdle();
    expect(h.op(del.id).state).toBe('failed');
    expect(h.op(a.id)).toEqual(original);
    expect(await remoteRecord(h.kit, 'Alice', SCROBBLE, a.rkey!)).not.toBeNull();

    const retry = enqueueScrobbleDelete(h.m, { did: h.alice, uri, origin: 'web' });
    await h.runUntilIdle();
    expect(h.op(retry.id).state).toBe('succeeded');
    expect(await remoteRecord(h.kit, 'Alice', SCROBBLE, a.rkey!)).toBeNull();
    expect(h.op(a.id)).toEqual({ ...original, record_json: null, digest: null });
    expect(h.op(b.id).record_json).toBe(b.record_json);
    expect(h.op(b.id).digest).toBe(b.digest);
    h.restart();
    expect(h.op(a.id)).toEqual({ ...original, record_json: null, digest: null });
    const duplicate = await acceptListens(h.m, {
      did: h.alice,
      origin: 'lastfm',
      listens: [{ input: listenInput(0) }],
      receiptMs: h.kit.clock.nowMs(),
    });
    expect(duplicate.results[0]).toMatchObject({ status: 'accepted', operationId: a.id, duplicate: true });
    expect(h.ops()).toHaveLength(4);
    expect((await h.run()).attempted).toBe(0);
    expect((await h.kit.repos.Alice.list(SCROBBLE)).map((r) => r.rkey)).toEqual([b.rkey]);
  });
});
