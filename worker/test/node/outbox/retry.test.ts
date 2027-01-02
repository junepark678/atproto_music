// Outbox retry schedule and attempt cap on the server (ADR 0005 §5.8, ADR 0004
// §5.2 step 3; N2-05; ports web/test/outbox/retry.test.ts, cases M3.2.2).
// Delays and attempts are counted as requests the fake PDS received, with the
// frozen clock moved by hand and nothing sleeping.

import { MAX_ATTEMPTS, nextDelayMs } from '@atmusic/core/write-policy';
import { expect, it, vi } from 'vitest';
import { EndedOAuthFlowError } from '../../../src/bff/oauth-stores';
import { acceptListens } from '../../../src/outbox/ingress';
import { PdsXrpc, sessionWriter } from '../../../src/outbox/pds-writer';
import { outboxExtension, resumeAfterSignIn } from '../../../src/outbox/runner';
import { CREATE, GET, type Harness, listenInput, remoteRecord, SCROBBLE, T0, withHarness, zeroJitter } from './support';

async function enqueueOne(h: Harness, i = 0) {
  const r = await acceptListens(h.m, {
    did: h.alice,
    origin: 'web',
    listens: [{ input: listenInput(i) }],
    receiptMs: h.kit.clock.nowMs(),
  });
  const first = r.results[0];
  if (first?.status !== 'accepted' || first.operationId === null) throw new Error('not accepted');
  return h.op(first.operationId);
}

it('a closed schema-publication gate leaves already-queued operations dormant across process restart', async () => {
  await withHarness(async (h) => {
    const op = await enqueueOne(h);
    h.m = { ...h.m, config: { ...h.m.config, publication: false } };

    expect(await h.run()).toMatchObject({ attempted: 0, nextDueMs: null, skipped: true });
    expect(h.op(op.id)).toMatchObject({ state: 'queued', attempts: 0 });
    expect(h.seen).toEqual([]);

    h.restart();
    expect(await h.run()).toMatchObject({ attempted: 0, nextDueMs: null, skipped: true });
    expect(h.op(op.id)).toMatchObject({ state: 'queued', attempts: 0 });
    expect(h.seen).toEqual([]);
    expect(h.kit.pds.Alice.count()).toBe(0);
  });
});

it('retry delays are 1, 2, 4 ... s capped at 300 s with zero jitter; Retry-After: 20 gives 20 s; exactly 10 attempts and no 11th PDS request', async () => {
  await withHarness(
    async (h) => {
      h.kit.pds.Alice.serverError(CREATE, 503, Number.POSITIVE_INFINITY);
      const op = await enqueueOne(h);
      // Persisted before the first attempt.
      expect(h.op(op.id)).toMatchObject({ state: 'queued', attempts: 0, due_at: T0 });
      expect(h.kit.pds.Alice.count()).toBe(0);

      const delays: number[] = [];
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const report = await h.run();
        const row = h.op(op.id);
        expect(h.kit.pds.Alice.count(CREATE)).toBe(attempt);
        expect([row.attempts, row.last_error]).toEqual([attempt, 'upstream_unavailable']);
        if (attempt === MAX_ATTEMPTS) break;
        expect(row.state).toBe('queued');
        const delay = row.due_at - h.kit.clock.nowMs();
        expect(report.nextDueMs).toBe(row.due_at);
        delays.push(delay);
        // Not one millisecond early.
        h.kit.clock.advance(delay - 1);
        expect((await h.run()).attempted).toBe(0);
        expect(h.kit.pds.Alice.count(CREATE)).toBe(attempt);
        h.kit.clock.advance(1);
      }
      expect(delays).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256].map((s) => s * 1000));
      // The tenth delay would be capped at 300 s; there is no eleventh attempt to wait for.
      expect(nextDelayMs(MAX_ATTEMPTS, zeroJitter())).toBe(300_000);
      expect(nextDelayMs(20, zeroJitter())).toBe(300_000);
      expect(h.op(op.id)).toMatchObject({ state: 'failed', last_error: 'upstream_unavailable', attempts: 10 });
      h.kit.clock.advance(3_600_000);
      expect(await h.run()).toMatchObject({ attempted: 0, nextDueMs: null });
      // A restarted process sends nothing more either.
      h.restart();
      expect(await h.run()).toMatchObject({ attempted: 0, nextDueMs: null });
      expect(h.kit.pds.Alice.count(CREATE)).toBe(10);
      expect(h.kit.pds.Alice.count()).toBe(10);
      // Every attempt sent the same persisted rkey and record.
      const sent = h.writers.sent.filter((s) => s.nsid === CREATE);
      expect(sent.map((s) => [s.body?.rkey, s.status])).toEqual(Array(10).fill([op.rkey, 503]));
      expect(sent.every((s) => JSON.stringify(s.body?.record) === op.record_json)).toBe(true);
      expect(await remoteRecord(h.kit, 'Alice', SCROBBLE, op.rkey!)).toBeNull();
    },
    { random: zeroJitter() },
  );

  // Retry-After: 20 raises the first delay from 1 s to 20 s.
  await withHarness(
    async (h) => {
      h.kit.pds.Alice.rateLimit(CREATE, 20);
      const op = await enqueueOne(h);
      await h.run();
      expect(h.op(op.id)).toMatchObject({ state: 'queued', attempts: 1, last_error: 'upstream_rate_limited' });
      expect(h.op(op.id).due_at - h.kit.clock.nowMs()).toBe(20_000);
      h.kit.clock.advance(19_999);
      await h.run();
      expect(h.kit.pds.Alice.count(CREATE)).toBe(1);
      h.kit.clock.advance(1);
      await h.runUntilIdle();
      expect(h.kit.pds.Alice.calls.filter({ nsid: CREATE }).map((c) => c.status)).toEqual([429, 200]);
      expect(h.op(op.id)).toMatchObject({ state: 'succeeded', attempts: 2 });
    },
    { random: zeroJitter() },
  );
});

it('jitter lengthens the stored retry delay; Retry-After beyond 300 s raises it to the cap, and the send still waits out the whole time without using an attempt', async () => {
  await withHarness(
    async (h) => {
      h.kit.pds.Alice.serverError(CREATE, 503, 1);
      h.kit.pds.Alice.rateLimit(CREATE, 600, 1);
      const op = await enqueueOne(h);
      await h.run();
      // 1 s plus half of its 250 ms of jitter.
      expect(h.op(op.id)).toMatchObject({ state: 'queued', attempts: 1, due_at: T0 + 1_125 });
      h.kit.clock.advance(1_124);
      expect((await h.run()).attempted).toBe(0);
      h.kit.clock.advance(1);
      await h.run();
      const limitedAt = h.kit.clock.nowMs();
      expect(h.op(op.id)).toMatchObject({ state: 'queued', attempts: 2, due_at: limitedAt + 300_000 });
      const statuses = () => h.kit.pds.Alice.calls.filter({ nsid: CREATE }).map((c) => c.status);
      expect(statuses()).toEqual([503, 429]);

      // Due again after 300 s, but the PDS asked for 600 s: the account's budget holds the send back.
      for (const wait of [300_000, 299_999]) {
        h.kit.clock.advance(wait);
        expect(await h.run()).toMatchObject({ nextDueMs: limitedAt + 600_000 });
        expect(statuses()).toEqual([503, 429]);
        expect(h.op(op.id)).toMatchObject({ state: 'queued', attempts: 2 });
      }
      h.kit.clock.advance(1);
      await h.run();
      expect(statuses()).toEqual([503, 429, 200]);
      expect(h.op(op.id)).toMatchObject({ state: 'succeeded', attempts: 3, last_error: null });
    },
    { random: { ...zeroJitter(), float: () => 0.5 } },
  );
});

it('a PDS that times out on every attempt ends the operation as failed after exactly 10 attempts, also across a restart', async () => {
  await withHarness(
    async (h) => {
      h.kit.pds.Alice.fail(
        { nsid: CREATE },
        {
          kind: 'respond',
          respond: () => {
            throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
          },
        },
        Number.POSITIVE_INFINITY,
      );
      const op = await enqueueOne(h);
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        await h.run();
        const row = h.op(op.id);
        expect(h.writers.sent).toHaveLength(attempt);
        expect(row).toMatchObject({
          state: attempt === MAX_ATTEMPTS ? 'failed' : 'queued',
          attempts: attempt,
          last_error: 'transport_timeout',
        });
        if (attempt < MAX_ATTEMPTS) {
          const delay = Math.min(1_000 * 2 ** (attempt - 1), 300_000);
          expect(row.due_at - h.kit.clock.nowMs()).toBe(delay);
          h.kit.clock.advance(delay);
        }
      }
      h.kit.clock.advance(3_600_000);
      expect(await h.run()).toMatchObject({ attempted: 0, nextDueMs: null });
      h.restart();
      expect(await h.run()).toMatchObject({ attempted: 0, nextDueMs: null });
      expect(h.writers.sent.map((s) => s.nsid)).toEqual(Array(10).fill(CREATE));
    },
    { random: zeroJitter() },
  );
});

it('Retry-After 20 raises next delay to 20s', async () => {
  await withHarness(
    async (h) => {
      h.kit.pds.Alice.rateLimit(CREATE, 20);
      const op = await enqueueOne(h);
      await h.run();
      const afterFirst = h.op(op.id);
      expect(h.kit.pds.Alice.calls.filter({ nsid: CREATE }).map((c) => c.status)).toEqual([429]);
      expect(afterFirst).toMatchObject({ state: 'queued', attempts: 1, last_error: 'upstream_rate_limited' });
      // Zero jitter would give 1 s; the server asked for 20 s.
      expect(afterFirst.due_at - h.kit.clock.nowMs()).toBe(20_000);
      h.kit.clock.advance(20_000);
      await h.runUntilIdle();
      const done = h.op(op.id);
      const remote = await remoteRecord(h.kit, 'Alice', SCROBBLE, op.rkey!);
      expect(done).toMatchObject({ state: 'succeeded', attempts: 2, last_error: null, result_cid: remote?.cid });
      expect(remote?.value).toEqual(JSON.parse(op.record_json!));
    },
    { random: zeroJitter() },
  );
});

it('one create retries 500 at +1s, then 429 Retry-After 20 at +20s, then succeeds', async () => {
  await withHarness(
    async (h) => {
      h.kit.pds.Alice.serverError(CREATE, 500, 1);
      h.kit.pds.Alice.rateLimit(CREATE, 20, 1);
      const op = await enqueueOne(h);

      await h.run();
      expect(h.kit.pds.Alice.calls.filter({ nsid: CREATE }).map((c) => c.status)).toEqual([500]);
      expect(h.op(op.id)).toMatchObject({ state: 'queued', attempts: 1, last_error: 'upstream_unavailable' });
      expect(h.op(op.id).due_at).toBe(h.kit.clock.nowMs() + 1_000);

      h.kit.clock.advance(999);
      expect((await h.run()).attempted).toBe(0);
      expect(h.kit.pds.Alice.calls.filter({ nsid: CREATE }).map((c) => c.status)).toEqual([500]);
      h.kit.clock.advance(1);
      await h.run();
      expect(h.kit.pds.Alice.calls.filter({ nsid: CREATE }).map((c) => c.status)).toEqual([500, 429]);
      expect(h.op(op.id)).toMatchObject({ state: 'queued', attempts: 2, last_error: 'upstream_rate_limited' });
      expect(h.op(op.id).due_at).toBe(h.kit.clock.nowMs() + 20_000);

      h.kit.clock.advance(19_999);
      expect((await h.run()).attempted).toBe(0);
      h.kit.clock.advance(1);
      await h.runUntilIdle();
      expect(h.kit.pds.Alice.calls.filter({ nsid: CREATE }).map((c) => c.status)).toEqual([500, 429, 200]);
      expect(h.op(op.id)).toMatchObject({ state: 'succeeded', attempts: 3, last_error: null });
      expect(await remoteRecord(h.kit, 'Alice', SCROBBLE, op.rkey!)).not.toBeNull();
    },
    { random: zeroJitter() },
  );
});

it('nonrecoverable PDS error fails the operation after exactly one request', async () => {
  await withHarness(async (h) => {
    h.kit.pds.Alice.fail(
      { nsid: CREATE },
      { kind: 'status', status: 400, error: 'InvalidRecord', message: 'Invalid record' },
      Number.POSITIVE_INFINITY,
    );
    const op = await enqueueOne(h);
    await h.runUntilIdle();
    h.kit.clock.advance(3_600_000);
    expect(await h.run()).toMatchObject({ attempted: 0, nextDueMs: null });
    expect(h.op(op.id)).toMatchObject({ state: 'failed', last_error: 'invalid_record', attempts: 1 });
    // One request in total: no retry, no getRecord, no hint.
    expect(h.writers.order()).toEqual([CREATE]);
    expect(h.kit.pds.Alice.count()).toBe(1);
    expect(h.db.one<{ n: number }>('SELECT count(*) AS n FROM hints')!.n).toBe(0);
  });
});

it('a crash during the tenth attempt is reconciled read-only, never with an eleventh create', async () => {
  await withHarness(
    async (h) => {
      h.kit.pds.Alice.serverError(CREATE, 500, 9);
      const op = await enqueueOne(h);
      for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
        await h.run();
        h.kit.clock.advance(h.op(op.id).due_at - h.kit.clock.nowMs());
      }
      expect(h.kit.pds.Alice.count(CREATE)).toBe(9);
      // The tenth send commits on the PDS, then the process dies.
      const crashed = h.writers.crashOn(CREATE, 'after_commit');
      void h.run();
      await crashed;
      expect(h.op(op.id)).toMatchObject({ state: 'running', attempts: 10 });

      h.restart();
      const before = h.writers.sent.length;
      await h.runUntilIdle();
      expect(h.writers.sent.slice(before).map((s) => s.nsid)).toEqual([GET]);
      expect(h.kit.pds.Alice.count(CREATE)).toBe(10);
      const remote = await remoteRecord(h.kit, 'Alice', SCROBBLE, op.rkey!);
      expect(h.op(op.id)).toMatchObject({ state: 'succeeded', attempts: 10, result_cid: remote!.cid });
    },
    { random: zeroJitter() },
  );
});

it('a tenth attempt interrupted and then blocked is reconciled after sign-in with exactly one getRecord and settles, also when that look first answers 401', async () => {
  await withHarness(
    async (h) => {
      h.kit.pds.Alice.serverError(CREATE, 500, 9);
      const op = await enqueueOne(h);
      for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
        await h.run();
        h.kit.clock.advance(h.op(op.id).due_at - h.kit.clock.nowMs());
      }
      const crashed = h.writers.crashOn(CREATE, 'after_commit');
      void h.run();
      await crashed;
      h.restart();

      // The restarted process finds the session gone: the row is blocked with its ten attempts.
      h.writers.signedOut.add(h.alice);
      expect(await h.run()).toMatchObject({ attempted: 0, blocked: 1, nextDueMs: null });
      expect(h.op(op.id)).toMatchObject({ state: 'blocked', attempts: 10, last_error: 'reauth_required' });

      // After sign-in, the look itself answers 401: blocked again, nothing counted, nothing written.
      h.writers.signedOut.delete(h.alice);
      h.kit.pds.Alice.fail({ nsid: GET }, { kind: 'status', status: 401, error: 'InvalidToken', message: 'expired' });
      expect(resumeAfterSignIn(h.m, h.alice)).toBe(1);
      const mark = h.writers.sent.length;
      expect(await h.run()).toMatchObject({ attempted: 1, blocked: 1, nextDueMs: null });
      expect(h.writers.sent.slice(mark).map((s) => [s.nsid, s.status])).toEqual([[GET, 401]]);
      expect(h.op(op.id)).toMatchObject({ state: 'blocked', attempts: 10, last_error: 'reauth_required' });

      // The next sign-in: exactly one more getRecord, the row settles, and nothing is left due.
      expect(resumeAfterSignIn(h.m, h.alice)).toBe(1);
      const reports = await h.runUntilIdle(5);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ attempted: 1, blocked: 0, nextDueMs: null });
      expect(h.writers.sent.slice(mark).map((s) => [s.nsid, s.status])).toEqual([
        [GET, 401],
        [GET, 200],
      ]);
      expect(h.kit.pds.Alice.count(CREATE)).toBe(10);
      const remote = await remoteRecord(h.kit, 'Alice', SCROBBLE, op.rkey!);
      expect(h.op(op.id)).toMatchObject({
        state: 'succeeded',
        attempts: 10,
        result_cid: remote!.cid,
        result_uri: `at://${h.alice}/${SCROBBLE}/${op.rkey}`,
      });
      expect(await h.run()).toMatchObject({ attempted: 0, nextDueMs: null });
      expect(h.writers.sent.length).toBe(mark + 2);
    },
    { random: zeroJitter() },
  );
});

it.each([
  { refusal: 'a sign-in', status: 400, error: 'ExpiredToken' },
  { refusal: 'a scope', status: 403, error: 'InsufficientScope' },
])('a refusal of $refusal whose connection ends before it is settled costs no attempt', async (c) => {
  for (const connection of ['replaced', 'ended'] as const) {
    await withHarness(async (h) => {
      const first = await enqueueOne(h, 0);
      h.db.run('UPDATE operations SET attempts = 9 WHERE id = ?', first.id);
      const second = await enqueueOne(h, 1);
      h.db.run('UPDATE operations SET due_at = due_at + 1 WHERE id = ?', second.id);
      const writerFor = h.writers.writerFor.bind(h.writers);
      let refused = false;
      h.writers.writerFor = async (did) => {
        const writer = await writerFor(did);
        if (writer === null) return null;
        return {
          ...writer,
          fetchHandler: async () => Response.json({ error: c.error }, { status: c.status }),
          connection: () => (refused ? connection : 'live'),
        };
      };
      // The answer has been read and classified; only its outcome is left to store.
      const procedure = PdsXrpc.prototype.procedure;
      const spy = vi.spyOn(PdsXrpc.prototype, 'procedure').mockImplementation(async function (this: PdsXrpc, ...args) {
        const result = await procedure.apply(this, args);
        refused = true;
        return result;
      });
      try {
        await h.run();
      } finally {
        spy.mockRestore();
      }
      const state = connection === 'replaced' ? 'queued' : 'blocked';
      expect(h.op(first.id)).toMatchObject({ state, attempts: 9 });
      expect(h.op(second.id)).toMatchObject({ state, attempts: 0 });

      h.writers.writerFor = writerFor;
      if (connection === 'ended') resumeAfterSignIn({ db: h.db, clock: h.kit.clock }, first.did);
      h.kit.clock.advance(1);
      await h.runUntilIdle(5);
      expect(h.op(first.id)).toMatchObject({ state: 'succeeded', attempts: 10 });
      expect(h.op(second.id)).toMatchObject({ state: 'succeeded', attempts: 1 });
    });
  }
});

it('a writer that joined the token refresh of an ended connection costs nothing and is not used again', async () => {
  await withHarness(async (h) => {
    const ops = [await enqueueOne(h, 0), await enqueueOne(h, 1)];
    for (const op of ops) h.db.run('UPDATE operations SET attempts = 9 WHERE id = ?', op.id);
    h.db.run('UPDATE operations SET due_at = due_at - 1 WHERE id = ?', ops[0]!.id);
    const writerFor = h.writers.writerFor.bind(h.writers);
    let asked = 0;
    h.writers.writerFor = async (did) => {
      const connection = { did, ended: false, flows: 0, callbacks: 0, signIns: 0, signOutPending: false };
      const fetchHandler = async () => {
        asked += 1;
        throw new EndedOAuthFlowError();
      };
      return sessionWriter({ did, connection, fetchHandler });
    };
    expect(await h.run()).toMatchObject({ blocked: 0, nextDueMs: h.kit.clock.nowMs() });
    expect(asked).toBe(1);
    for (const op of ops) expect(h.op(op.id)).toMatchObject({ state: 'queued', attempts: 9 });

    h.writers.writerFor = writerFor;
    await h.runUntilIdle(5);
    for (const op of ops) expect(h.op(op.id)).toMatchObject({ state: 'succeeded', attempts: 10 });
  });
});

it('the outbox extension timer runs due work and reschedules itself at the next retry', async () => {
  await withHarness(
    async (h) => {
      h.kit.pds.Alice.serverError(CREATE, 503, 1);
      const op = await enqueueOne(h);
      const scheduled: [string, number, unknown][] = [];
      const ctx = {
        deps: h.m,
        schedule: (name: 'outbox', dueAtMs: number, options?: unknown) => {
          scheduled.push([name, dueAtMs, options]);
          return dueAtMs;
        },
        kick: () => null,
      };
      const extension = outboxExtension({ writers: h.writers });
      expect(extension.name).toBe('outbox');
      extension.start?.(ctx as never, T0);
      expect(scheduled).toEqual([['outbox', T0, undefined]]);
      await extension.timers!.outbox!(T0, ctx as never);
      expect(h.op(op.id)).toMatchObject({ state: 'queued', attempts: 1 });
      expect(scheduled.at(-1)).toEqual(['outbox', T0 + 1_000, { force: true }]);
      h.kit.clock.advance(1_000);
      await extension.timers!.outbox!(T0 + 1_000, ctx as never);
      expect(h.op(op.id)).toMatchObject({ state: 'succeeded', attempts: 2 });
      // Nothing is left: the timer is not rescheduled (one-shot until the next kick).
      expect(scheduled).toHaveLength(2);
    },
    { random: zeroJitter() },
  );
});
