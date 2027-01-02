// Follow and unfollow (ADR 0005 §5.8, ADR 0004 §5.2 step 6; N2-05). Ports
// web/src/outbox/follow-ops.ts and crates/atproto/src/pds/follow.rs.
//
// - Follow (`follow.put`): createRecord at the deterministic rkey
//   'f' + hex(sha256(subject)). When a record already exists there (a retry,
//   a crash after the commit, or another client), the existing-same-subject
//   rule applies: the same subject is success and keeps its original
//   `createdAt`; a different subject is terminal `remote_record_conflict` and
//   is never overwritten.
// - Unfollow (`follow.delete`): listRecords over the owner's own
//   `<prefix>.follow` collection, page by page, and deleteRecord with
//   swapRecord for every record whose subject matches, including duplicates
//   written at other rkeys by other clients. Records with other subjects are
//   kept. No matching record is success with no delete. Each confirmed delete
//   is hinted at once, so an attempt cut short never loses one. The intent `{subject}` is stored as the
//   operation's record_json (never sent); its rkey is the deterministic one.
// - Consecutive identical intents reuse the latest queued/running/blocked or
//   succeeded operation identity (atomically). Failed/cancelled intents may
//   be retried afresh, as may completed intents contradicted by a newer
//   verified remote proof identity not present at admission; opposite intents
//   always get distinct ids and run FIFO.

import { buildFollowRecord, MSG_SELF_FOLLOW, validateDidSyntax } from '@atmusic/core/follow';
import { followRkey } from '@atmusic/core/record-key';
import type { ValidationFailure } from '@atmusic/core/scrobble';
import type { OperationRow, Origin } from '../app/rows';
import type { ModuleDeps } from '../do/contracts';
import type { Db } from '../do/db';
import { WRITE_COST } from './budget';
import { ownRecordKey } from './delete-ops';
import { insertOperation, newOperationId, outboxCollections, prepare, recordOf, unsettledAt } from './operations';
import { eachListedRecord, failureOutcome, type HintTarget, type Outcome, writeCommitRev } from './pds-writer';
import type { ExecContext, Executor } from './runner';
import { createWithReconcile, hasIdentity, lookupCreate } from './scrobble-ops';

export type EnqueueResult = { ok: true; operation: OperationRow } | { ok: false; reason: ValidationFailure };

export interface EnqueueFollowArgs {
  did: string;
  subject: string;
  origin: Origin;
  kick?: () => void;
  beforeCommit?: () => void;
}

interface FollowProof {
  uri: string;
  revision: string;
}

/** Current verified contradictions, including duplicate-rkey follows for DELETE. */
function contraryProofs(
  db: Db,
  did: string,
  subject: string,
  collection: string,
  rkey: string,
  create: boolean,
): FollowProof[] {
  return create
    ? db.all<FollowProof>(
        `SELECT r.uri, r.revision FROM record_state r WHERE r.uri = ?
         AND NOT EXISTS (SELECT 1 FROM follows f WHERE f.uri = r.uri AND f.subject = ?)`,
        `at://${did}/${collection}/${rkey}`,
        subject,
      )
    : db.all<FollowProof>(
        `SELECT r.uri, r.revision FROM follows f JOIN record_state r ON r.uri = f.uri
         WHERE f.actor = ? AND f.subject = ? ORDER BY r.uri`,
        did,
        subject,
      );
}

async function enqueueFollowIntent(m: ModuleDeps, args: EnqueueFollowArgs, create: boolean): Promise<EnqueueResult> {
  const prefix = m.config.prefix;
  if (prefix === null) throw new RangeError('the namespace gate is closed: no lexicon prefix');
  const collection = outboxCollections(prefix).follow;
  let record: Record<string, unknown>;
  if (create) {
    const built = buildFollowRecord({ actor: args.did, subject: args.subject }, prefix, m.clock);
    if (!built.ok) return { ok: false, reason: built.reason };
    record = built.record as unknown as Record<string, unknown>;
  } else {
    const syntax = validateDidSyntax(args.subject);
    if (!syntax.ok) return { ok: false, reason: syntax.reason };
    if (args.subject === args.did) {
      return { ok: false, reason: { field: 'subject', code: 'invalid_field', message: MSG_SELF_FOLLOW } };
    }
    record = { subject: args.subject };
  }
  const prepared = await prepare(record);
  const rkey = await followRkey(args.subject);
  const now = m.clock.nowMs();
  const kind = create ? 'follow.put' : 'follow.delete';
  const operation = m.db.tx(() => {
    args.beforeCommit?.();
    // Only the latest intent may coalesce: searching for ANY earlier matching
    // PUT would collapse PUT → DELETE → PUT and lose the final follow. Keep
    // this read and the insert in one synchronous transaction, after awaits.
    const latest = m.db.one<OperationRow>(
      `SELECT * FROM operations WHERE did = ? AND collection = ? AND rkey = ?
       ORDER BY rowid DESC LIMIT 1`,
      args.did,
      collection,
      rkey,
    );
    if (latest?.kind === kind && ['queued', 'running', 'blocked', 'succeeded'].includes(latest.state)) {
      // Compare proof identities with admission, never settlement time. Proof
      // drain can precede a delayed PDS acknowledgement, and multiple commits
      // can be verified in the same millisecond. An unchanged contrary proof
      // from before admission is only indexing lag, not a new external intent.
      const baseline =
        latest.follow_proof_json === null
          ? [] // Legacy receipt: conservatively refresh if any contrary proof exists.
          : (JSON.parse(latest.follow_proof_json) as FollowProof[]);
      const revisions = new Map(baseline.map((proof) => [proof.uri, proof.revision]));
      const contradicted =
        latest.state === 'succeeded' &&
        contraryProofs(m.db, args.did, args.subject, collection, rkey, create).some(
          (proof) => revisions.get(proof.uri) !== proof.revision,
        );
      if (!contradicted) return latest;
    }
    return insertOperation(
      m.db,
      {
        id: newOperationId(m.random),
        did: args.did,
        kind,
        origin: args.origin,
        collection,
        rkey,
        prepared,
        dueAt: now,
        followProofJson: JSON.stringify(contraryProofs(m.db, args.did, args.subject, collection, rkey, create)),
        predecessors: unsettledAt(m.db, args.did, collection, rkey),
      },
      now,
    );
  });
  args.kick?.();
  return { ok: true, operation };
}

/** Persists a follow of `subject` at the deterministic rkey. */
export function enqueueFollow(m: ModuleDeps, args: EnqueueFollowArgs): Promise<EnqueueResult> {
  return enqueueFollowIntent(m, args, true);
}

/** Persists an unfollow: every record with this subject in the owner's follow collection is deleted. */
export function enqueueUnfollow(m: ModuleDeps, args: EnqueueFollowArgs): Promise<EnqueueResult> {
  return enqueueFollowIntent(m, args, false);
}

function subjectOf(op: OperationRow): string | null {
  const subject = recordOf(op)?.subject;
  return typeof subject === 'string' ? subject : null;
}

/** The existing-same-subject rule: same `$type` and subject; `createdAt` may differ. */
function sameSubject(op: OperationRow): (remote: unknown) => Promise<boolean> {
  return async (remote) => {
    if (remote === null || typeof remote !== 'object') return false;
    const value = remote as { $type?: unknown; subject?: unknown };
    return value.$type === op.collection && value.subject === subjectOf(op);
  };
}

async function followIdentity(op: OperationRow, ctx: ExecContext): Promise<boolean> {
  const subject = subjectOf(op);
  if (!hasIdentity(op, ctx, ctx.collections.follow) || subject === null || subject === op.did) return false;
  try {
    return (await followRkey(subject)) === op.rkey;
  } catch {
    return false;
  }
}

export const followPutExecutor: Executor = {
  async execute(op, ctx) {
    if (!(await followIdentity(op, ctx))) return { kind: 'permanent', code: 'invalid_follow_identity' };
    return createWithReconcile(op, ctx, sameSubject(op));
  },
  async reconcile(op, ctx) {
    if (!(await followIdentity(op, ctx))) return { kind: 'permanent', code: 'invalid_follow_identity' };
    return lookupCreate(op, ctx, sameSubject(op), 'attempts_exhausted');
  },
};

/**
 * Lists the owner's records of `op.collection`, page by page, and deletes
 * (with swapRecord) every one `matches` accepts. Shared by unfollow and
 * unlove. Each record the PDS confirms deleted (or already gone) has its hint
 * queued at once (`ctx.hint`), before the next request: an attempt cut short
 * later (5xx, InvalidSwap, 429, the budget, a sign-in) leaves it deleted, and
 * the next attempt's listing no longer shows it, so its hint cannot wait for
 * the operation's success. `alwaysHint` (unfollow's deterministic rkey) is
 * hinted on every success.
 */
export async function deleteMatching(
  op: OperationRow,
  ctx: ExecContext,
  matches: (value: unknown) => boolean,
  alwaysHint: readonly HintTarget[] = [],
  beforeDelete?: (target: { uri: string; cid: string }) => void,
  deleteFailed?: (target: { uri: string; cid: string }) => void,
  deleteSucceeded?: (target: { uri: string; cid: string }, commitRev: string | null) => void,
): Promise<Outcome> {
  const stopped = await eachListedRecord(ctx.xrpc, op.collection, async (r) => {
    const rkey = ownRecordKey(r.uri, op.did, op.collection);
    if (rkey === null || !matches(r.value)) return null;
    // Each delete is budget-checked; one the budget stops waits, and the next attempt lists again.
    const refused = ctx.afford(WRITE_COST.delete);
    if (refused !== null) return refused;
    beforeDelete?.({ uri: r.uri, cid: r.cid });
    // Not `ctx.write`: a confirmed delete leaves nothing open, and an attempt cut short later lists again.
    const result = await ctx.xrpc.procedure(
      'com.atproto.repo.deleteRecord',
      { repo: op.did, collection: op.collection, rkey, swapRecord: r.cid },
      'delete',
    );
    if (!result.ok) {
      const failure = result.failure;
      // InvalidSwap: the record changed since the listing; relist on the next attempt.
      if (failure.code === 'repository_changed') {
        deleteFailed?.({ uri: r.uri, cid: r.cid });
        return { kind: 'transient', code: 'repository_changed' };
      }
      // Already gone is what we wanted.
      if (failure.kind !== 'missing') return failureOutcome(failure);
    } else {
      // Love passes this callback to persist its deletion boundary before the
      // hint can cause a projection transaction. Other delete callers omit it.
      deleteSucceeded?.({ uri: r.uri, cid: r.cid }, writeCommitRev(result.body));
    }
    ctx.hint([{ collection: op.collection, rkey }]);
    return null;
  });
  return stopped ?? { kind: 'succeeded', hints: [...alwaysHint] };
}

/** Read-only check: no matching record is left. Success hints `alwaysHint`, as `deleteMatching`. */
export async function noneMatching(
  op: OperationRow,
  ctx: ExecContext,
  matches: (value: unknown) => boolean,
  alwaysHint: readonly HintTarget[] = [],
): Promise<Outcome> {
  const left: Outcome = { kind: 'transient', code: 'remote_delete_unconfirmed' };
  const stopped = await eachListedRecord(ctx.xrpc, op.collection, async (r) =>
    ownRecordKey(r.uri, op.did, op.collection) !== null && matches(r.value) ? left : null,
  );
  return stopped ?? { kind: 'succeeded', hints: [...alwaysHint] };
}

function subjectMatches(op: OperationRow): (value: unknown) => boolean {
  const subject = subjectOf(op);
  return (value) => value !== null && typeof value === 'object' && (value as { subject?: unknown }).subject === subject;
}

export const followDeleteExecutor: Executor = {
  async execute(op, ctx) {
    if (!(await followIdentity(op, ctx))) return { kind: 'permanent', code: 'invalid_follow_identity' };
    return deleteMatching(op, ctx, subjectMatches(op), [{ collection: op.collection, rkey: op.rkey as string }]);
  },
  async reconcile(op, ctx) {
    if (!(await followIdentity(op, ctx))) return { kind: 'permanent', code: 'invalid_follow_identity' };
    return noneMatching(op, ctx, subjectMatches(op), [{ collection: op.collection, rkey: op.rkey as string }]);
  },
};
