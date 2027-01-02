// A write that may have been carried out, or was rate limited, costs its
// attempt also when the attempt then ends for want of a sign-in, a scope or
// budget (`ExecContext.write`, ADR 0005 §5.8). Whether the account or the batch
// lane has to wait is decided on its own. Fakes only, a frozen clock.

import { nextDelayMs } from '@atmusic/core/write-policy';
import { expect, it } from 'vitest';
import { applyRecordProof } from '../../../src/do/write/apply-record';
import { createJob } from '../../../src/imports/jobs';
import { enqueueBatchListenDelete } from '../../../src/outbox/batch-delete-ops';
import { chargePoints } from '../../../src/outbox/budget';
import { enqueueScrobbleDelete } from '../../../src/outbox/delete-ops';
import { enqueueFollow } from '../../../src/outbox/follow-ops';
import { enqueueLove } from '../../../src/outbox/love-ops';
import { insertOperation, newOperationId, prepare } from '../../../src/outbox/operations';
import type { ConnectionState } from '../../../src/outbox/pds-writer';
import { HEAD_RETRY_MS } from '../../../src/outbox/removal-fence';
import { resumeAfterSignIn } from '../../../src/outbox/runner';
import { enqueueScrobbleCreates } from '../../../src/outbox/scrobble-ops';
import { enqueueSettings } from '../../../src/outbox/settings-ops';
import { proofAt } from '../../write/support';
import {
  APPLY,
  CREATE,
  DELETE,
  GET,
  type Harness,
  listenInput,
  PREFIX,
  PUT,
  SCROBBLE,
  T0,
  withHarness,
  zeroJitter,
} from './support';

const BATCH = `${PREFIX}.scrobbleBatch`;
const RKEY = '3lb2sentwrite';
const LISTEN = { artist: 'A', track: 'T', listenedAt: '2026-01-14T10:00:00Z', createdAt: '2026-01-15T12:00:00Z' };
const LISTENS = {
  $type: BATCH,
  createdAt: '2026-01-15T12:00:00Z',
  listens: [
    { id: '3lb2batchidab', ...LISTEN },
    { id: '3lb2batchidac', ...LISTEN, listenedAt: '2026-01-14T11:00:00Z' },
  ],
};
const WRITES = new Set([CREATE, PUT, DELETE, APPLY]);

async function listens(h: Harness, n: number): Promise<string[]> {
  const created = await enqueueScrobbleCreates(h.m, {
    did: h.alice,
    origin: 'web',
    inputs: Array.from({ length: n }, (_, i) => listenInput(i)),
  });
  if (!created.ok) throw new Error('enqueue failed');
  return created.operations.map((op) => op.id);
}

/** What can be under way, each as its tenth attempt. */
const WORK = {
  listen: async (h: Harness) => (await listens(h, 1))[0]!,
  'imported batch': async (h: Harness) => {
    const prepared = await prepare(LISTENS);
    return insertOperation(
      h.db,
      {
        id: newOperationId(h.m.random),
        did: h.alice,
        kind: 'scrobble.create',
        origin: 'import',
        collection: BATCH,
        rkey: RKEY,
        prepared,
        dueAt: T0,
      },
      T0,
    ).id;
  },
  setting: async (h: Harness) => {
    const set = await enqueueSettings(h.m, { did: h.alice, indexing: 'enabled', origin: 'web' });
    if (!set.ok) throw new Error('enqueue failed');
    return set.operation.id;
  },
  follow: async (h: Harness) => {
    const follow = await enqueueFollow(h.m, { did: h.alice, subject: h.bob, origin: 'web' });
    if (!follow.ok) throw new Error('enqueue failed');
    return follow.operation.id;
  },
  love: async (h: Harness) => {
    const love = await enqueueLove(h.m, { did: h.alice, input: { artist: 'A', track: 'T' }, origin: 'web' });
    if (!love.ok) throw new Error('enqueue failed');
    return love.operation.id;
  },
  'removal of a record': async (h: Harness) => {
    await h.kit.externalPut('Alice', SCROBBLE, RKEY, { $type: SCROBBLE, ...LISTEN });
    return enqueueScrobbleDelete(h.m, { did: h.alice, uri: `at://${h.alice}/${SCROBBLE}/${RKEY}`, origin: 'web' }).id;
  },
  'removal of a listen of a batch': async (h: Harness) => {
    h.seedUser(h.alice);
    await h.kit.externalPut('Alice', BATCH, RKEY, LISTENS);
    const proof = await proofAt(h.kit.repos.Alice, BATCH, RKEY);
    const at = { receiptNs: BigInt(T0) * 1_000_000n, nowNs: BigInt(T0) * 1_000_000n, prefix: PREFIX };
    expect(h.db.tx(() => applyRecordProof(h.db, proof, at)).outcome).toBe('applied');
    const uri = `at://${h.alice}/${BATCH}/${RKEY}`;
    return enqueueBatchListenDelete(h.m, { did: h.alice, uri, listenIds: ['3lb2batchidab'], origin: 'web' }).id;
  },
} as const;
type Work = keyof typeof WORK;

type Forward = () => Promise<Response>;
/** What a request of the run is answered; undefined: whatever the PDS says. */
type Answer = (nsid: string, forward: Forward, body: string) => Promise<Response | undefined> | undefined;

/** Runs once with `answer` between the writer and the PDS. `connection`: what the writer's connection has become. */
async function runWith(h: Harness, answer: Answer, connection: () => ConnectionState = () => 'live') {
  const writerFor = h.writers.writerFor.bind(h.writers);
  h.writers.writerFor = async (did) => {
    const writer = await writerFor(did);
    if (writer === null) return null;
    return {
      ...writer,
      connection,
      fetchHandler: async (path, init) => {
        const forward = () => writer.fetchHandler(path, init);
        const nsid = path.replace(/^\/xrpc\//, '').replace(/\?.*$/, '');
        return (await answer(nsid, forward, String(init?.body ?? ''))) ?? forward();
      },
    };
  };
  try {
    return await h.run();
  } finally {
    h.writers.writerFor = writerFor;
  }
}

const error = (status: number, name: string, message?: string, headers?: Record<string, string>) =>
  Response.json({ error: name, ...(message === undefined ? {} : { message }) }, { status, headers });
/** The PDS carries the write out and says something else. */
const done = (say: () => Response) => async (forward: Forward) => {
  expect((await forward()).status).toBe(200);
  return say();
};
const not = (say: () => Response) => async () => say();
const DUPLICATE = 'there is already a value at key';
/** The server asks for two minutes: with a whole answer, one that breaks off, and one too long to read. */
const WAIT = { 'retry-after': '120' };
const BREAKS_OFF = () => new ReadableStream({ pull: (controller) => controller.error(new Error('reset')) });
const limit = (body: string | ReadableStream) => new Response(body, { status: 429, headers: WAIT });
const LIMITS = [
  { said: '429', answer: () => error(429, 'RateLimitExceeded', undefined, WAIT) },
  {
    said: '429, cut off',
    answer: () => limit(BREAKS_OFF()),
  },
  { said: '429, too long', answer: () => limit('x'.repeat(65_537)) },
];

const CREATES = ['listen', 'imported batch'] as const;
const REMOVALS = ['removal of a record', 'removal of a listen of a batch'] as const;
const SENT = [
  ...(Object.keys(WORK) as Work[]).map((work) => ({
    work,
    said: '200 and nothing else',
    answer: done(() => Response.json('done')),
  })),
  ...CREATES.map((work) => ({
    work,
    said: '500, already there',
    answer: done(() => error(500, 'InternalServerError', DUPLICATE)),
  })),
  { work: REMOVALS[1], said: '500', answer: done(() => error(500, 'InternalServerError')) },
  { work: REMOVALS[1], said: '200', answer: (forward: Forward) => forward() },
];
const REFUSED = [
  ...CREATES.map((work) => ({
    work,
    said: '409, already there',
    answer: not(() => error(409, 'RecordAlreadyExists')),
  })),
  ...REMOVALS.map((work) => ({ work, said: '404', answer: not(() => error(404, 'RecordNotFound')) })),
  { work: 'setting' as const, said: '404', answer: not(() => error(404, 'RecordNotFound')) },
];
const CONNECTIONS = ['live', 'ended', 'replaced'] as const;
const on = <T extends object>(cases: readonly T[]) =>
  cases.flatMap((c) => CONNECTIONS.map((connection) => ({ ...c, connection })));

const NO_SIGN_IN = () => error(401, 'AuthenticationRequired');
/** Refuses only the record: the repository head is public. */
const NO_SCOPE = () => error(403, 'InsufficientScope');

/** The tenth attempt, or the one after `attempts`: its write gets `answer`, and the requests after it `refusal`. */
async function refuseReadBack(
  h: Harness,
  c: { work: Work; answer: (forward: Forward) => Promise<Response>; connection: ConnectionState },
  refusal: () => Response,
  attempts = 9,
) {
  const id = await WORK[c.work](h);
  h.db.run('UPDATE operations SET attempts = ? WHERE id = ?', attempts, id);
  let wrote = false;
  let refused = false;
  const report = await runWith(
    h,
    async (nsid, forward) => {
      if (WRITES.has(nsid)) {
        wrote = true;
        return c.answer(forward);
      }
      if (!wrote || (refusal === NO_SCOPE && nsid !== GET)) return undefined;
      refused = true;
      return refusal();
    },
    () => (refused ? c.connection : 'live'),
  );
  expect(refused).toBe(true);
  return { id, report };
}

/** After the last attempt: a removal looks until it knows, anything else once. */
const lastLook = (h: Harness, work: Work) =>
  (REMOVALS as readonly Work[]).includes(work) ? HEAD_RETRY_MS : nextDelayMs(10, h.m.random);

const writes = (h: Harness) => h.writers.sent.filter((request) => WRITES.has(request.nsid)).length;

it.each(on(SENT))(
  'a tenth attempt ($work) answered $said whose read-back has no sign-in counts, connection $connection',
  async (c) => {
    await withHarness(
      async (h) => {
        const { id } = await refuseReadBack(h, c, NO_SIGN_IN);
        expect(h.op(id)).toMatchObject({
          state: c.connection === 'replaced' ? 'queued' : 'blocked',
          attempts: 10,
          due_at: T0 + lastLook(h, c.work),
        });

        // Nothing is sent an eleventh time: the next run only looks, and finds the write carried out.
        const sent = writes(h);
        if (c.connection !== 'replaced') expect(resumeAfterSignIn(h.m, h.alice)).toBe(1);
        h.kit.clock.advance(lastLook(h, c.work));
        await h.runUntilIdle(5);
        expect(h.op(id)).toMatchObject({ state: 'succeeded', attempts: 10 });
        expect(writes(h)).toBe(sent);
      },
      { random: zeroJitter() },
    );
  },
);

it.each(on(SENT))(
  'a tenth attempt ($work) answered $said and then an outage of four minutes still succeeds, connection $connection',
  async (c) => {
    await withHarness(async (h) => {
      const { id } = await refuseReadBack(h, c, NO_SIGN_IN);
      if (c.connection !== 'replaced') resumeAfterSignIn(h.m, h.alice);
      const sent = writes(h);
      for (let waited = 0; waited < 900_000; waited += 5_000) {
        await runWith(h, async () => (waited < 240_000 ? error(503, 'InternalServerError') : undefined));
        h.kit.clock.advance(5_000);
      }
      expect(h.op(id)).toMatchObject({ state: 'succeeded', attempts: 10 });
      expect(writes(h)).toBe(sent);
    });
  },
);

it.each(on(REFUSED))(
  'a tenth attempt ($work) answered $said whose read-back has no sign-in is repeated, connection $connection',
  async (c) => {
    await withHarness(async (h) => {
      const { id } = await refuseReadBack(h, c, NO_SIGN_IN);
      expect(h.op(id)).toMatchObject({
        state: c.connection === 'replaced' ? 'queued' : 'blocked',
        attempts: 9,
        due_at: T0,
      });
      const sent = writes(h);
      if (c.connection !== 'replaced') resumeAfterSignIn(h.m, h.alice);
      await h.runUntilIdle(5);
      expect(h.op(id)).toMatchObject({ state: 'succeeded', attempts: 10 });
      expect(writes(h)).toBe(sent + 1);
    });
  },
);

it.each(on(LIMITS))(
  'a tenth attempt answered $said whose read-back has no sign-in is the last one, connection $connection',
  async (c) => {
    await withHarness(async (h) => {
      const { id } = await refuseReadBack(h, { ...c, work: REMOVALS[1], answer: not(c.answer) }, NO_SIGN_IN);
      expect(h.op(id)).toMatchObject({ state: c.connection === 'replaced' ? 'queued' : 'blocked', attempts: 10 });
      const sent = writes(h);
      if (c.connection !== 'replaced') resumeAfterSignIn(h.m, h.alice);
      h.kit.clock.advance(3_600_000);
      await h.runUntilIdle(5);
      expect(h.op(id)).toMatchObject({ state: 'failed', attempts: 10 });
      expect(writes(h)).toBe(sent);
    });
  },
);

it.each(
  on([
    ...LIMITS.map((c) => ({ ...c, work: REMOVALS[1] })),
    { said: '503', work: REMOVALS[1], answer: () => error(503, 'InternalServerError', undefined, WAIT) },
    ...CREATES.map((work) => ({
      said: '503, already there',
      work,
      answer: () => error(503, 'InternalServerError', DUPLICATE, WAIT),
    })),
  ]).flatMap((c) => [
    { ...c, lacks: 'sign-in', refusal: NO_SIGN_IN },
    // A single record fails for want of a scope while the connection is there, as it always did.
    ...(c.work === 'listen' && c.connection === 'live' ? [] : [{ ...c, lacks: 'scope', refusal: NO_SCOPE }]),
  ]),
)(
  'a write ($work) answered $said waits as long as the server asks when its read-back lacks the $lacks, connection $connection',
  async (c) => {
    await withHarness(async (h) => {
      const { id } = await refuseReadBack(h, { ...c, answer: not(c.answer) }, c.refusal, 0);
      const lane = c.lacks === 'scope' && c.connection === 'live';
      expect(h.op(id)).toMatchObject({
        state: c.connection === 'replaced' ? 'queued' : 'blocked',
        attempts: 1,
        due_at: T0 + 120_000,
        last_error:
          c.connection === 'replaced' ? expect.any(String) : lane ? 'batch_scope_required' : 'reauth_required',
      });
      const sent = writes(h);
      if (c.connection !== 'replaced') resumeAfterSignIn(h.m, h.alice);
      h.kit.clock.advance(119_999);
      await h.runUntilIdle(5);
      expect(writes(h)).toBe(sent);
      h.kit.clock.advance(1);
      await h.runUntilIdle(5);
      expect(h.op(id)).toMatchObject({ state: 'succeeded', attempts: 2 });
    });
  },
);

it.each(
  on([
    { asks: 'nothing', headers: undefined, due: 120_000 },
    { asks: 'less', headers: { 'retry-after': '25' }, due: 120_000 },
    { asks: 'more', headers: { 'retry-after': '200' }, due: 200_000 },
  ]),
)(
  'a listen whose batch was answered 503 with a wait keeps it when its own write asks for $asks, connection $connection',
  async (c) => {
    await withHarness(async (h) => {
      const [first, second] = (await listens(h, 2)) as [string, string];
      let refused = false;
      await runWith(
        h,
        async (nsid) => {
          if (nsid === APPLY) return error(503, 'InternalServerError', DUPLICATE, WAIT);
          if (nsid === CREATE) return error(500, 'InternalServerError', DUPLICATE, c.headers);
          if (nsid !== GET) return undefined;
          refused = true;
          return NO_SIGN_IN();
        },
        () => (refused ? c.connection : 'live'),
      );
      const state = c.connection === 'replaced' ? 'queued' : 'blocked';
      expect(h.op(first)).toMatchObject({ state, attempts: 1, due_at: T0 + c.due });
      expect(h.op(second)).toMatchObject({ state, attempts: 1, due_at: T0 + 120_000 });

      const sent = writes(h);
      if (c.connection !== 'replaced') resumeAfterSignIn(h.m, h.alice);
      h.kit.clock.advance(119_999);
      await h.runUntilIdle(5);
      expect(writes(h)).toBe(sent);
      h.kit.clock.advance(c.due - 119_999);
      await h.runUntilIdle(5);
      for (const id of [first, second]) expect(h.op(id)).toMatchObject({ state: 'succeeded', attempts: 2 });
    });
  },
);

it.each(
  [
    ...CREATES.map((work) => ({ work, answer: () => error(503, 'InternalServerError', DUPLICATE, WAIT) })),
    { work: REMOVALS[1], answer: () => error(503, 'InternalServerError', undefined, WAIT) },
  ].flatMap((c) => [
    { ...c, finds: 'nothing new', fails: () => false },
    { ...c, finds: 'an outage', fails: () => true },
    // The repository head can still be read, so a removal may send the same request again.
    { ...c, finds: 'an outage of the record only', fails: (nsid: string) => nsid === GET },
  ]),
)('a write ($work) answered 503 waits as long as the server asks when its read-back finds $finds', async (c) => {
  await withHarness(async (h) => {
    const id = await WORK[c.work](h);
    let wrote = false;
    let readBack = 0;
    await runWith(h, async (nsid) => {
      if (WRITES.has(nsid)) {
        wrote = true;
        return c.answer();
      }
      if (wrote) readBack += 1;
      return wrote && c.fails(nsid) ? error(500, 'InternalServerError') : undefined;
    });
    expect(readBack).toBeGreaterThan(0);
    await expectDueAgain(h, id, 1);
  });
});

/** Queued after `attempts`, and sent again only when the two minutes that the server asked for are over. */
async function expectDueAgain(h: Harness, id: string, attempts: number): Promise<void> {
  expect(h.op(id)).toMatchObject({ state: 'queued', attempts, due_at: h.kit.clock.nowMs() + 120_000 });
  const sent = writes(h);
  h.kit.clock.advance(119_999);
  await h.runUntilIdle(5);
  expect(writes(h)).toBe(sent);
  h.kit.clock.advance(1);
  await h.runUntilIdle(5);
  expect(h.op(id)).toMatchObject({ state: 'succeeded', attempts: attempts + 1 });
}

/** A first send of the removal that stays unknown, then a repeat that is rate limited and cannot be read back. */
async function limitedRepeat(h: Harness, work: (typeof REMOVALS)[number], attempts: number): Promise<string> {
  const id = await WORK[work](h);
  const outage = () => error(500, 'InternalServerError');
  await runWith(h, async (nsid) => (WRITES.has(nsid) ? outage() : undefined));
  expect(h.op(id)).toMatchObject({ state: 'queued', attempts: 1, removal_send_state: 'pending' });
  h.db.run('UPDATE operations SET attempts = ? WHERE id = ?', attempts - 1, id);
  h.kit.clock.advance(10_000);
  let limited = false;
  let unread = false;
  await runWith(h, async (nsid) => {
    if (WRITES.has(nsid)) {
      limited = true;
      return error(429, 'RateLimitExceeded', undefined, WAIT);
    }
    if (!limited || nsid !== GET) return undefined;
    unread = true;
    return outage();
  });
  expect(unread).toBe(true);
  return id;
}

it.each(REMOVALS)(
  'a repeated send (%s) that is rate limited and cannot be read back waits as long as the server asks',
  async (work) => {
    await withHarness(async (h) => {
      const id = await limitedRepeat(h, work, 2);
      expect(h.op(id)).toMatchObject({ last_error: 'removal_send_unresolved' });
      await expectDueAgain(h, id, 2);
    });
  },
);

it.each(REMOVALS)('a tenth send (%s) that cannot be read back is looked at again soon', async (work) => {
  await withHarness(async (h) => {
    const id = await limitedRepeat(h, work, 10);
    expect(h.op(id)).toMatchObject({ state: 'queued', attempts: 10 });
    const before = { sent: writes(h), looks: h.writers.count(GET) };
    h.kit.clock.advance(10_000);
    await h.runUntilIdle(5);
    expect(h.writers.count(GET)).toBeGreaterThan(before.looks);
    expect(writes(h)).toBe(before.sent);
  });
});

it.each([401, 403].flatMap((status) => (['ended', 'replaced'] as const).map((connection) => ({ status, connection }))))(
  'a removal behind a tenth one goes on soon when that read-back is refused with a $status that breaks off, connection $connection',
  async (c) => {
    await withHarness(async (h) => {
      const first = await WORK[REMOVALS[1]](h);
      const uri = `at://${h.alice}/${BATCH}/${RKEY}`;
      const behind = enqueueBatchListenDelete(h.m, {
        did: h.alice,
        uri,
        listenIds: ['3lb2batchidac'],
        origin: 'web',
      }).id;
      h.db.run('UPDATE operations SET attempts = 9 WHERE id = ?', first);
      let wrote = false;
      let refused = false;
      await runWith(
        h,
        async (nsid, forward) => {
          if (WRITES.has(nsid)) {
            wrote = true;
            return forward();
          }
          if (!wrote || nsid !== GET) return undefined;
          refused = true;
          return new Response(BREAKS_OFF(), { status: c.status });
        },
        () => (refused ? c.connection : 'live'),
      );
      expect(refused).toBe(true);
      expect(h.op(first)).toMatchObject({ state: c.connection === 'ended' ? 'blocked' : 'queued', attempts: 10 });

      if (c.connection === 'ended') resumeAfterSignIn(h.m, h.alice);
      h.kit.clock.advance(HEAD_RETRY_MS);
      await h.runUntilIdle(5);
      expect(h.op(first)).toMatchObject({ state: 'succeeded', attempts: 10 });
      expect(h.op(behind)).toMatchObject({ state: 'succeeded', attempts: 1 });
    });
  },
);

it('imported listens of a split batch that cannot be read before their own send wait as long as the server asks', async () => {
  await withHarness(async (h) => {
    const ids = await listens(h, 2);
    createJob(h.db, { id: 'job', did: h.alice, source: 'lastfm_json', remoteUser: null, now: T0 });
    for (const [seq, id] of ids.entries()) {
      h.db.run("UPDATE operations SET origin = 'import', import_job_id = 'job' WHERE id = ?", id);
      h.db.run(
        `INSERT INTO import_items(job_id, seq, dedupe_key, listened_at, record_json, state, operation_id)
         VALUES ('job', ?, ?, '2026-01-14T10:00:00.000000000Z', '{}', 'queued', ?)`,
        seq,
        `key${seq}`,
        id,
      );
      // A chained removal keeps the listen out of the import batches, so it is sent by itself.
      const { rkey } = h.op(id);
      const removal = { did: h.alice, kind: 'scrobble.delete', origin: 'web', collection: SCROBBLE, rkey } as const;
      insertOperation(h.db, { ...removal, id: newOperationId(h.m.random), dueAt: T0, predecessors: [id] }, T0);
    }
    let split = false;
    await runWith(h, async (nsid) => {
      if (nsid === APPLY) {
        split = true;
        return error(503, 'InternalServerError', DUPLICATE, WAIT);
      }
      return split && nsid === GET ? error(500, 'InternalServerError') : undefined;
    });
    expect(h.writers.count(CREATE)).toBe(0);
    for (const id of ids) expect(h.op(id)).toMatchObject({ state: 'queued', attempts: 1, due_at: T0 + 120_000 });
  });
});

it.each(on((Object.keys(WORK) as Work[]).flatMap((work) => [401, 403].map((status) => ({ work, status })))))(
  'a tenth attempt ($work) refused with a $status that breaks off is repeated unless the connection ($connection) is there',
  async (c) => {
    await withHarness(async (h) => {
      const id = await WORK[c.work](h);
      h.db.run('UPDATE operations SET attempts = 9 WHERE id = ?', id);
      let refused = false;
      await runWith(
        h,
        async (nsid) => {
          if (!WRITES.has(nsid)) return undefined;
          refused = true;
          return new Response(BREAKS_OFF(), { status: c.status });
        },
        () => (refused ? c.connection : 'live'),
      );
      const state = { live: 'failed', ended: 'blocked', replaced: 'queued' }[c.connection];
      expect(h.op(id)).toMatchObject({ state, attempts: c.connection === 'live' ? 10 : 9 });
      if (c.connection === 'live') return;

      if (c.connection === 'ended') resumeAfterSignIn(h.m, h.alice);
      await h.runUntilIdle(5);
      expect(h.op(id)).toMatchObject({ state: 'succeeded', attempts: 10 });
    });
  },
);

it.each([
  { said: '200 and nothing else', status: 200 },
  { said: '429', status: 429 },
  { said: '500', status: 500 },
])('a batch removal answered $said whose read-back lacks the scope still holds the batch lane', async (c) => {
  await withHarness(async (h) => {
    const answer = () => (c.status === 200 ? Response.json('done') : error(c.status, 'Unavailable'));
    const other = await WORK['imported batch'](h);
    h.db.run("UPDATE operations SET rkey = '3lb2sentother', due_at = due_at + 1 WHERE id = ?", other);
    const work = REMOVALS[1];
    const { id, report } = await refuseReadBack(h, { work, answer: not(answer), connection: 'live' }, NO_SCOPE);
    expect(report).toMatchObject({ blocked: 2 });
    expect(h.op(id)).toMatchObject({ state: 'blocked', attempts: 10, last_error: 'batch_scope_required' });
    expect(h.op(other)).toMatchObject({ state: 'blocked', attempts: 0, last_error: 'batch_scope_required' });
  });
});

it('a setting that may be stored but cannot be read back for want of a sign-in stops the work after it', async () => {
  await withHarness(async (h) => {
    const answer = not(() => Response.json('done'));
    const listen = await WORK.listen(h);
    h.db.run('UPDATE operations SET due_at = due_at + 1 WHERE id = ?', listen);
    const { id, report } = await refuseReadBack(h, { work: 'setting', answer, connection: 'live' }, NO_SIGN_IN);
    expect(report).toMatchObject({ attempted: 1, blocked: 2 });
    expect(h.op(id)).toMatchObject({ state: 'blocked', attempts: 10 });
    expect(h.op(listen)).toMatchObject({ state: 'blocked', attempts: 0 });
  });
});

it.each(['ended', 'replaced'] as const)(
  'a listen of a split batch that may be stored counts when the connection is $0 only later in the batch',
  async (connection) => {
    await withHarness(async (h) => {
      const [stored, rest] = (await listens(h, 2)) as [string, string];
      h.db.run('UPDATE operations SET attempts = 9');
      let now: ConnectionState = 'live';
      await runWith(
        h,
        async (nsid, forward, body) => {
          if (nsid === APPLY) return error(400, 'InvalidRecord');
          if (nsid === CREATE) {
            if (body.includes(h.op(stored).rkey!)) return done(() => Response.json('done'))(forward);
            now = connection;
            return NO_SIGN_IN();
          }
          // The read-back of the first listen, while the connection is still there. Before the send both were absent.
          return h.writers.count(CREATE) === 0 ? undefined : NO_SCOPE();
        },
        () => now,
      );
      const state = connection === 'ended' ? 'blocked' : 'queued';
      expect(h.op(stored)).toMatchObject({ state, attempts: 10 });
      expect(h.op(rest)).toMatchObject({ state, attempts: 9 });

      if (connection === 'ended') resumeAfterSignIn(h.m, h.alice);
      await h.runUntilIdle(5);
      h.kit.clock.advance(400_000);
      await h.runUntilIdle(5);
      expect(h.op(stored)).toMatchObject({ state: 'succeeded', attempts: 10 });
      expect(h.op(rest)).toMatchObject({ state: 'succeeded', attempts: 10 });
      expect(await h.kit.repos.Alice.list(SCROBBLE)).toHaveLength(2);
    });
  },
);

it.each([
  { said: '500, already there', status: 500, attempts: 1 },
  { said: '409, already there', status: 409, attempts: 0 },
])('a batch answered $said, whose halves have no budget or no sign-in left, counts $attempts attempts', async (c) => {
  for (const short of ['budget', 'sign-in'] as const) {
    await withHarness(async (h) => {
      const ids = await listens(h, 4);
      let batches = 0;
      await runWith(h, async (nsid) => {
        if (nsid !== APPLY) return undefined;
        batches += 1;
        if (batches > 1) return NO_SIGN_IN();
        if (short === 'budget') chargePoints(h.db, h.alice, 4_490, T0);
        return error(c.status, 'InternalServerError', DUPLICATE);
      });
      expect(batches).toBe(short === 'budget' ? 1 : 2);
      for (const id of ids) {
        expect(h.op(id)).toMatchObject({ state: short === 'budget' ? 'queued' : 'blocked', attempts: c.attempts });
      }
    });
  }
});
