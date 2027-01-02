// The outbox's port to a user's PDS (ADR 0005 §5.8 "Writer port", §3.5; N2-05).
//
// `PdsWriter` is what the outbox needs of an OAuth session: the DID and
// `fetchHandler(pathname, init)`, which resolves the path against the
// session's PDS and adds the DPoP-bound authorization. Production passes
// `@atproto/oauth-client-node`'s `OAuthSession` (through `sessionWriter`),
// whose client is built with `fetch: policyFetch` (N2-03), so every PDS write
// goes through the pinned transport, the URL policy, `redirect: 'manual'`
// (any 3xx is TransportError `redirect`, never followed), the 10 s deadline
// and the body caps of PDS_WRITER_CAPS. Tests pass a writer over the same
// policyFetch and the fake PDS.
//
// `PdsWriterSource.writerFor(did)` answers null when the DID has no usable
// session (sign-in required): its operations become `blocked`, without an
// attempt (ADR §5.8 Re-authentication). A token that cannot be refreshed
// during a request (`ReauthRequiredError`, or the OAuth client's
// TokenRefreshError / TokenRevokedError / TokenInvalidError) and a PDS 401 /
// InvalidToken / ExpiredToken have the same effect. So has a writer whose
// connection the owner has ended (`PdsWriter.connection`), except that the work
// is queued again at once when the owner has signed in again since (runner.ts).
//
// `PdsXrpc` ports web/src/outbox/runner.ts `PdsXrpc`: every failure is
// classified with @atmusic/core/write-policy (crates/atproto/src/pds/write.rs
// and reconcile.rs): transient (network, 5xx, 429 with its requested wait,
// InvalidSwap), ambiguous create (RecordAlreadyExists), missing (404 /
// RecordNotFound) or permanent. A TransportError is transient with the code
// `transport_<code>`, e.g. `transport_redirect`. Before each write request
// the hooks charge its points (budget.ts) and after it they read the
// rate-limit headers.

import type { Clock } from '@atmusic/core/deps';
import { isTid } from '@atmusic/core/syntax';
import { classify, classifyResponse, type WriteOperation } from '@atmusic/core/write-policy';
import { TokenInvalidError, TokenRefreshError, TokenRevokedError } from '@atproto/oauth-client-node';
import { type Connection, EndedOAuthFlowError, oauthConnectionFlow } from '../bff/oauth-stores';
import { WRITE_COST } from './budget';

/** policyFetch caps for PdsWriter requests (bound by the composition, N2-03/N4-01). */
export const PDS_WRITER_CAPS = Object.freeze({ maxRequestBytes: 1_000_000, maxResponseBytes: 1_048_576 });

export interface PdsWriter {
  readonly did: string;
  /** Granted OAuth scopes, when the provider exposes the saved token scope. */
  readonly scope?: string;
  /** `OAuthSession.fetchHandler`: `pathname` is resolved against the session's PDS. */
  fetchHandler(pathname: string, init?: RequestInit): Promise<Response>;
  /** Throws when nothing can be sent any more, as `fetchHandler` would. */
  check?(): void;
  /** What the owner has done with this writer's connection since; `live` when absent. */
  connection?(): ConnectionState;
}

/**
 * `ended`: the owner has disconnected, so the writer sends nothing more, and a
 * refusal of its credentials says nothing about the next ones. `replaced`: the
 * same, and the account has a session again.
 */
export type ConnectionState = 'live' | 'ended' | 'replaced';

export interface PdsWriterSource {
  /** The DID's writer; null when it has no usable OAuth session (sign-in required). */
  writerFor(did: string): Promise<PdsWriter | null>;
}

/** The session cannot be used without a new sign-in. */
export class ReauthRequiredError extends Error {
  constructor(message = 'sign-in required', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ReauthRequiredError';
  }
}

function isReauthError(error: unknown): boolean {
  return (
    error instanceof ReauthRequiredError ||
    error instanceof TokenRefreshError ||
    error instanceof TokenRevokedError ||
    error instanceof TokenInvalidError
  );
}

/** Adapts an OAuth session (`{did, fetchHandler}`) to PdsWriter. */
export function sessionWriter(
  session: {
    readonly did: string;
    readonly connection: Connection;
    fetchHandler(pathname: string, init?: RequestInit): Promise<Response>;
  },
  connected: () => boolean = () => true,
): PdsWriter {
  // A writer can also join a token refresh of the connection before its own. It is
  // as useless as a replaced one then, and the next run takes another.
  let joinedEnded = false;
  const token = session.connection;
  const check = () => {
    // With this cause (`unsent`), the failure proves that the request wrote nothing.
    if (token?.ended || joinedEnded || !connected()) {
      throw new ReauthRequiredError(undefined, { cause: new EndedOAuthFlowError() });
    }
  };
  return {
    did: session.did,
    check,
    connection: () => {
      if (!token?.ended && !joinedEnded) return 'live';
      return connected() ? 'replaced' : 'ended';
    },
    fetchHandler: async (pathname, init) => {
      check();
      try {
        return await oauthConnectionFlow.run(token, () => session.fetchHandler(pathname, init));
      } catch (error) {
        if (error instanceof EndedOAuthFlowError) {
          joinedEnded = true;
          throw new ReauthRequiredError(undefined, { cause: error });
        }
        if (isReauthError(error)) throw new ReauthRequiredError();
        throw error;
      }
    },
  };
}

export type FailureKind = 'transient' | 'permanent' | 'ambiguous_create' | 'missing' | 'reauth';

export interface Failure {
  kind: FailureKind;
  /** An error slug (`^[a-z0-9_]{1,64}$`). */
  code: string;
  /** HTTP status of the answer, when there was one. */
  status?: number;
  /** The connection had ended before the request left: nothing was written. */
  unsent?: true;
  retryAfterMs?: number;
  error?: string;
  message?: string;
}

export type XrpcResult = { ok: true; status: number; body: unknown } | { ok: false; failure: Failure };

/** A write that may have been carried out, or that the PDS rate limited: its attempt counts, whatever follows. */
export interface SentWrite {
  /** Why it is not settled, as the operation's error slug. */
  code: string;
  retryAfterMs?: number;
}

/** What a write's answer means for its attempt; null when it was refused or never left, so it wrote nothing. */
export function sentWrite(result: XrpcResult): SentWrite | null {
  if (result.ok) return { code: 'remote_write_unconfirmed' };
  const { kind, code, status, retryAfterMs } = result.failure;
  // By the status: the body may be unreadable. A 5xx may answer a create that was carried out, also when it
  // says "already exists" (`ambiguous_create`).
  if (kind === 'reauth' || (status !== undefined && status >= 400 && status < 500 && status !== 429)) return null;
  return {
    code: kind === 'transient' ? code : 'remote_write_unconfirmed',
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

export type RecordLookup =
  | { kind: 'present'; uri: string; cid: string; value: unknown }
  | { kind: 'absent' }
  | { kind: 'failed'; failure: Failure };

/**
 * The owner's repository head as its own PDS reports it
 * (`com.atproto.sync.getLatestCommit`): the commit CID a write's `swapCommit`
 * names and that commit's revision. Server metadata, not a verified proof.
 */
export type RepoHead = { kind: 'head'; cid: string; rev: string } | { kind: 'failed'; failure: Failure };

/** A base32 CIDv1 string, as a PDS reports commit and record CIDs. */
const CID_SYNTAX = /^b[a-z2-7]{8,256}$/;

/**
 * The commit revision a successful write response reports (`commit.rev`),
 * when it is a TID newer than the head `checked` the write was sent against;
 * otherwise null (absent, malformed, or not after the checked head).
 */
export function reportedCommitRev(body: unknown, checked: string): string | null {
  const rev = writeCommitRev(body);
  return rev !== null && rev > checked ? rev : null;
}

/** A successful write's repository commit revision, or null for an invalid/absent commit receipt. */
export function writeCommitRev(body: unknown): string | null {
  if (body === null || typeof body !== 'object') return null;
  const commit = (body as { commit?: unknown }).commit;
  if (commit === null || typeof commit !== 'object') return null;
  const { cid, rev } = commit as { cid?: unknown; rev?: unknown };
  if (typeof cid !== 'string' || !CID_SYNTAX.test(cid) || typeof rev !== 'string' || !isTid(rev)) return null;
  return rev;
}

export interface ListedRecord {
  uri: string;
  cid: string;
  value: unknown;
}

export interface XrpcHooks {
  /** Before a write request is sent: charge its points. */
  beforeWrite?(points: number): void;
  /** After a write request answered (any status). */
  afterWrite?(response: { status: number; headers: Headers }, retryAfterMs?: number): void;
}

const MAX_SUCCESS_BODY_BYTES = 1024 * 1024;

const SLUG = /^[a-z0-9_]{1,64}$/;

function transportCode(error: unknown): string | null {
  if (error instanceof Error && error.name === 'TransportError') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') {
      const slug = `transport_${code}`;
      if (SLUG.test(slug)) return slug;
    }
  }
  return null;
}

/** Points a write request costs (as the reference PDS charges it). */
export function writePoints(nsid: string, body: Record<string, unknown>): number {
  switch (nsid) {
    case 'com.atproto.repo.createRecord':
      return WRITE_COST.create;
    case 'com.atproto.repo.putRecord':
      return WRITE_COST.update;
    case 'com.atproto.repo.deleteRecord':
      return WRITE_COST.delete;
    case 'com.atproto.repo.applyWrites': {
      let points = 0;
      for (const w of Array.isArray(body.writes) ? (body.writes as { $type?: unknown }[]) : []) {
        if (w.$type === 'com.atproto.repo.applyWrites#create') points += WRITE_COST.create;
        else if (w.$type === 'com.atproto.repo.applyWrites#update') points += WRITE_COST.update;
        else points += WRITE_COST.delete;
      }
      return points;
    }
    default:
      return 0;
  }
}

/** XRPC over a PdsWriter; every failure is classified. */
export class PdsXrpc {
  constructor(
    private readonly writer: PdsWriter,
    private readonly clock: Clock,
    private readonly hooks: XrpcHooks = {},
  ) {}

  get did(): string {
    return this.writer.did;
  }

  get scope(): string | undefined {
    return this.writer.scope;
  }

  get connection(): ConnectionState {
    return this.writer.connection?.() ?? 'live';
  }

  /** POST a procedure. `operation` decides whether "already exists" is ambiguous. */
  procedure(
    nsid: string,
    body: Record<string, unknown>,
    operation: WriteOperation,
    encoded?: string,
  ): Promise<XrpcResult> {
    return this.send(
      `/xrpc/${nsid}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: encoded ?? JSON.stringify(body),
      },
      operation,
      writePoints(nsid, body),
    );
  }

  query(nsid: string, params: Record<string, string>): Promise<XrpcResult> {
    const search = new URLSearchParams(params).toString();
    return this.send(
      `/xrpc/${nsid}?${search}`,
      { method: 'GET', headers: { accept: 'application/json' } },
      'put',
      null,
    );
  }

  /** A request that got no answer. */
  private unanswered(error: unknown, operation: WriteOperation): XrpcResult {
    const unsent =
      error instanceof Error && error.cause instanceof EndedOAuthFlowError ? { unsent: true as const } : {};
    if (isReauthError(error)) return { ok: false, failure: { kind: 'reauth', code: 'reauth_required', ...unsent } };
    const code = transportCode(error);
    if (code !== null) return { ok: false, failure: { kind: 'transient', code } };
    const c = classify(error, { operation, clock: this.clock });
    return { ok: false, failure: { ...c } };
  }

  /** `points`: what a write costs; null for a read. Nothing is awaited before the request is handed over. */
  private async send(
    path: string,
    init: RequestInit,
    operation: WriteOperation,
    points: number | null,
  ): Promise<XrpcResult> {
    try {
      this.writer.check?.();
    } catch (error) {
      return this.unanswered(error, operation);
    }
    if (points !== null) this.hooks.beforeWrite?.(points);
    let response: Response;
    try {
      response = await this.writer.fetchHandler(path, init);
    } catch (error) {
      return this.unanswered(error, operation);
    }
    if (response.status < 200 || response.status > 299) {
      const c = await classifyResponse(response, { operation, clock: this.clock });
      if (points !== null) this.hooks.afterWrite?.(response, c.retryAfterMs);
      const failure: Failure = { ...c, status: response.status };
      // Decided after the body was read: what an ended connection is refused for is not a fault of the record. A write
      // whose refusal breaks off was refused all the same.
      const cutOff =
        points !== null &&
        c.code === 'upstream_transport_error' &&
        (response.status === 401 || response.status === 403);
      if (c.code === 'sign_in_required' || ((c.code === 'forbidden_scope' || cutOff) && this.connection !== 'live')) {
        failure.kind = 'reauth';
      }
      return { ok: false, failure };
    }
    if (points !== null) this.hooks.afterWrite?.(response);
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      return { ok: false, failure: { kind: 'transient', code: transportCode(error) ?? 'upstream_transport_error' } };
    }
    if (text.length > MAX_SUCCESS_BODY_BYTES) {
      return { ok: false, failure: { kind: 'transient', code: 'upstream_transport_error' } };
    }
    let body: unknown = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { ok: true, status: response.status, body };
  }

  /**
   * `com.atproto.sync.getLatestCommit` for the owner's own repository, over
   * this authenticated writer transport (a public GET; no write points). Its
   * CID and revision must be well-formed; nothing else about them is trusted.
   */
  async latestCommit(): Promise<RepoHead> {
    const result = await this.query('com.atproto.sync.getLatestCommit', { did: this.did });
    if (!result.ok) return { kind: 'failed', failure: result.failure };
    const body = result.body as { cid?: unknown; rev?: unknown } | null;
    if (
      body === null ||
      typeof body !== 'object' ||
      typeof body.cid !== 'string' ||
      !CID_SYNTAX.test(body.cid) ||
      typeof body.rev !== 'string' ||
      !isTid(body.rev)
    ) {
      return { kind: 'failed', failure: { kind: 'transient', code: 'invalid_repository_head' } };
    }
    return { kind: 'head', cid: body.cid, rev: body.rev };
  }

  /** `com.atproto.repo.getRecord` on the owner's own PDS. */
  async getRecord(collection: string, rkey: string): Promise<RecordLookup> {
    const result = await this.query('com.atproto.repo.getRecord', { repo: this.did, collection, rkey });
    if (!result.ok) {
      if (result.failure.kind === 'missing') return { kind: 'absent' };
      return { kind: 'failed', failure: result.failure };
    }
    const body = result.body as { uri?: unknown; cid?: unknown; value?: unknown } | null;
    const expected = `at://${this.did}/${collection}/${rkey}`;
    if (body === null || typeof body !== 'object' || typeof body.cid !== 'string') {
      return { kind: 'failed', failure: { kind: 'transient', code: 'invalid_pds_response' } };
    }
    if (body.uri !== expected) {
      return { kind: 'failed', failure: { kind: 'permanent', code: 'remote_record_identity_mismatch' } };
    }
    return { kind: 'present', uri: expected, cid: body.cid, value: body.value };
  }

  /**
   * One `listRecords` page (100 records, newest rkey first) of a collection in
   * the owner's repo, and the cursor of the next page (null after the last).
   * Callers walk the pages one at a time (`eachListedRecord`), so a large
   * collection is never held in memory.
   */
  async listPage(
    collection: string,
    cursor?: string,
  ): Promise<{ ok: true; records: ListedRecord[]; cursor: string | null } | { ok: false; failure: Failure }> {
    const params: Record<string, string> = { repo: this.did, collection, limit: '100' };
    if (cursor !== undefined) params.cursor = cursor;
    const result = await this.query('com.atproto.repo.listRecords', params);
    if (!result.ok) return { ok: false, failure: result.failure };
    const body = result.body as { records?: unknown; cursor?: unknown } | null;
    if (body === null || typeof body !== 'object' || !Array.isArray(body.records)) {
      return { ok: false, failure: { kind: 'transient', code: 'invalid_pds_response' } };
    }
    const records: ListedRecord[] = [];
    for (const item of body.records as unknown[]) {
      const r = item as { uri?: unknown; cid?: unknown; value?: unknown } | null;
      if (r === null || typeof r !== 'object' || typeof r.uri !== 'string' || typeof r.cid !== 'string') {
        return { ok: false, failure: { kind: 'transient', code: 'invalid_pds_response' } };
      }
      records.push({ uri: r.uri, cid: r.cid, value: r.value });
    }
    const last = typeof body.cursor !== 'string' || body.cursor === '' || records.length === 0;
    if (!last && body.cursor === cursor) {
      // A cursor that does not advance would list the same page forever.
      return { ok: false, failure: { kind: 'transient', code: 'invalid_pds_response' } };
    }
    return { ok: true, records, cursor: last ? null : (body.cursor as string) };
  }
}

/**
 * Pages a listing walks at most: 1,000,000 records, far beyond any follow or
 * love collection, only so that a PDS serving endless cursors cannot hold an
 * attempt forever.
 */
export const MAX_LIST_PAGES = 10_000;

/**
 * Calls `visit` for every record of `collection`, page by page (each page is
 * visited before the next is requested). `visit` returning an outcome stops
 * the walk with it. Null when every record was visited.
 */
export async function eachListedRecord(
  xrpc: PdsXrpc,
  collection: string,
  visit: (record: ListedRecord) => Promise<Outcome | null>,
): Promise<Outcome | null> {
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const listed = await xrpc.listPage(collection, cursor);
    if (!listed.ok) return failureOutcome(listed.failure);
    for (const record of listed.records) {
      const stop = await visit(record);
      if (stop !== null) return stop;
    }
    if (listed.cursor === null) return null;
    cursor = listed.cursor;
  }
  return { kind: 'permanent', code: 'too_many_records' };
}

/** A record write that ended: what to hint, and what to persist. */
export interface HintTarget {
  collection: string;
  rkey: string;
}

/** What an attempt (or a read-only reconcile) concluded. */
export type Outcome =
  /** Done. `note` is kept as the operation's `error` slug (e.g. `record_not_ours`); `hints` are notified. */
  | { kind: 'succeeded'; uri?: string; cid?: string; hints: HintTarget[]; note?: string; swapCid?: string }
  | { kind: 'transient'; code: string; retryAfterMs?: number; swapCid?: string }
  | { kind: 'permanent'; code: string; remoteError?: string; remoteMessage?: string; status?: number }
  /**
   * A read could not establish remote state; retry later without spending a
   * write attempt. `code` names why (default `remote_state_unavailable`).
   * `counted`: this attempt did send a write (it stays counted), and the
   * operation now only holds read-only (a removal whose requested state was
   * reached, outbox/removal-fence.ts), so it is never failed for attempts.
   */
  | { kind: 'waiting'; untilMs: number; code?: string; counted?: boolean }
  /** Definite record rejection: atomically replace this batch with durable children. */
  | {
      kind: 'split';
      children: Array<{ id: string; rkey: string; prepared: { record: object; digest: string }; entryIds: string[] }>;
    }
  /**
   * The session needs a new sign-in: the operation becomes `blocked`, and the
   * attempt is not counted unless it sent a write (`SentWrite`).
   */
  | { kind: 'reauth'; code?: string }
  /**
   * The point budget cannot afford the next write of this attempt now: it
   * waits until `untilMs` (the binding window's end), and the attempt is not
   * counted unless it sent a write (`SentWrite`).
   */
  | { kind: 'deferred'; untilMs: number };

/** A classified failure as an outcome (`ambiguous_create`/`missing` must be handled by the caller first). */
export function failureOutcome(failure: Failure): Outcome {
  switch (failure.kind) {
    case 'transient':
      return failure.retryAfterMs !== undefined
        ? { kind: 'transient', code: failure.code, retryAfterMs: failure.retryAfterMs }
        : { kind: 'transient', code: failure.code };
    case 'permanent':
      return {
        kind: 'permanent',
        code: failure.code,
        ...(failure.error === undefined ? {} : { remoteError: failure.error }),
        ...(failure.message === undefined ? {} : { remoteMessage: failure.message }),
        ...(failure.status === undefined ? {} : { status: failure.status }),
      };
    case 'reauth':
      return { kind: 'reauth' };
    default:
      // ambiguous_create / missing reaching here means the caller could not decide.
      return { kind: 'transient', code: 'remote_write_unconfirmed' };
  }
}
