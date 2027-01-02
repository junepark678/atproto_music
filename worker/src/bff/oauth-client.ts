// The confidential atproto OAuth client of the BFF (ADR 0005 §5.1, §5.2, §5.5,
// §5.6; N2-03).
//
// NodeOAuthClient instances (@atproto/oauth-client-node 0.5.10) at the
// client_id of client-metadata.ts, one per live DID connection, constructed
// with:
//   - the keyset of keyset.ts (private_key_jwt, ES256);
//   - the sealed stores of oauth-stores.ts;
//   - a connection-scoped `requestLock` (refreshes within one connection are
//     serialised; an old connection cannot hold or share a new one's cache);
//   - `identityResolver` = identity-adapter.ts over our identity module, and a
//     refusing `handleResolver`, so the library never builds its own PLC or DNS
//     resolver (§5.2, review round 1 #13);
//   - `fetch` = policyFetch (N1-05) with the OAuth caps: every PAR, token,
//     revocation and metadata request, and every PDS request made through
//     `session.fetchHandler`, goes through the URL policy and the pinned
//     transport, and a network failure is a TransportError, never a TypeError
//     (the library deletes sessions on TypeError);
//   - `responseMode: 'query'`; `allowHttp` is never set;
//   - a runtime whose randomness (PKCE verifier, state, assertion jti, DPoP
//     keys) comes from the injected Random, and metadata and nonce caches on the
//     injected clock.
//
// `authorize(handle, {bindingHash})` resolves the handle with our module,
// applies the caller's sign-in policy, refuses an authorization server without
// PAR or S256 PKCE before anything is stored, and stores the state with the
// login-binding hash (SHA-256 of the `__Host-atmusic_oauth` cookie) in
// `oauth_states.session_binding`. A failure after the library stored the state
// (a PAR error) deletes that row, so nothing is left behind.
//
// `callback(params, {bindingHash})` refuses a missing, unknown, expired or
// mismatching state before the code exchange (the mismatching state is
// consumed), then lets the library exchange the code, then runs the **binding
// check** of §5.5: the session's `sub` must be the DID sign-in started for (the
// handle-resolved DID), and `identity.resolveDid(sub, {fresh: true})` must name
// a PDS whose authorization server is the session's issuer.
//
// **Callback failures use the v1.2 contract codes** (api/openapi.yaml
// /oauth/callback, API.md, ADR §5.5/§5.6): a missing, replayed, expired or
// unknown state, a cookie mismatch, a malformed authorization response, an
// issuer or subject mismatch and an identity our rules reject are all 403
// `oauth_binding_mismatch`; a transient failure is 502 `oauth_upstream`. The
// finer cause is `OAuthFlowError.reason`, for logs and the sign-in page's
// message, never a response code. `oauth_denied` (an AS-reported error) is the
// signal for N3-01's 303 to `/signin?error=denied` or `?error=provider`, not a
// response body.
//   - A definite mismatch (another DID, another issuer, or a document our rules
//     reject) revokes the new session and is 403 `oauth_binding_mismatch`. A
//     session for another DID is not even stored: work that belongs to one
//     account's connection cannot touch another account's session.
//   - A resolution error (PLC or DNS timeout, 5xx, TransportError) revokes
//     nothing: the new session stays stored (the library has already checked
//     the issuer through our resolver), and the caller sets no cookie and
//     answers 502 `oauth_upstream`; the previous session was already revoked by
//     the library, so revoking the new one would leave the DID with none.
//
// **Hooks (§5.2).** `onSessionUpdated(sub)` sets `accounts.oauth_status` to
// `active` and moves the DID's `blocked` operations back to `queued`.
// `onSessionDeleted(sub)` sets `reauth_required` and blocks the DID's queued
// operations — except inside the library's own callback (`replacingSession`):
// `OAuthClient.callback()` always revokes the previous session of the DID before
// storing the new one (oauth-client.js:196-205), and that deletion only removes
// the old row. A user who signs in again with queued and blocked operations
// therefore ends `active` with them runnable, never `reauth_required`. A session
// lost in any other way is marked and journaled at once, also during a callback;
// the callback route then refuses a sign-in that is left without a session.
//
// **One callback at a time per connection.** Each replaces the session before it
// and may have to revoke its own after a failed binding check, so a second one
// waits: it can neither lose its session to the first one's check nor leave a
// session at the provider that nothing here refers to.
// The library's callback also keeps the account's lock from reading the previous
// session until the new one is stored, so no refresh of the previous one can end
// afterwards and delete or replace the new one. A revoke that waited for it leaves
// the new session alone.
//
// **revoke(did)** (sign-out, keepalive, reconciliation) does not use the
// library's `revoke(sub)`, whose `finally` deletes whatever session the DID has
// once the upstream request returns — possibly one a concurrent sign-in stored
// meanwhile, which would then stay live at the AS with no local record
// (review round 1). Instead, under the connection-scoped per-DID request lock
// (so a same-connection refresh cannot rotate the tokens under it), it snapshots the session,
// revokes that session's token upstream, and then, synchronously, deletes the
// row only if it is still that session (`delIfUnchanged`, journaled in the
// same transaction). It writes `signed_out` and blocks queued operations only
// when the DID then has no session at all; while a callback of the DID is in
// flight that decision waits until the callback ends, so a sign-in that
// completes wins and one that fails still leaves the account `signed_out`.

import { createECDH, createHash } from 'node:crypto';
import { isResolvableDid } from '@atmusic/atproto/identity/did-doc';
import { normalizeHandleInput } from '@atmusic/atproto/identity/handle';
import { isIdentityError } from '@atmusic/atproto/identity/resolver';
import type { IdentityResolver, ResolvedIdentity } from '@atmusic/atproto/identity/types';
import type { Clock, Random } from '@atmusic/core/deps';
import {
  JoseKey,
  NodeOAuthClient,
  type NodeOAuthClientOptions,
  OAuthCallbackError,
  type OAuthSession,
  requestLocalLock,
} from '@atproto/oauth-client-node';
import type { Revocations } from '../app/revocations';
import type { Box } from '../crypto/box';
import type { Logger } from '../do/contracts';
import type { Db } from '../do/db';
import { TransportError } from '../node/pinned-transport';
import { bindPolicyFetch, type PolicyCaps, type PolicyFetch } from '../node/policy-fetch';
import type { ClientMetadataDocument } from './client-metadata';
import { createOAuthIdentityResolver } from './identity-adapter';
import type { OAuthKeyset } from './keyset';
import {
  ClockTtlStore,
  type ConditionalDeleteOutcome,
  type Connection,
  EndedOAuthFlowError,
  encodeAppState,
  type NodeSavedSession,
  OAuthSessionStore,
  OAuthStateStore,
  OtherAccountError,
  oauthConnectionFlow,
  outsideConnection,
  type Replacement,
  replacingSession,
} from './oauth-stores';

/**
 * policyFetch caps for the OAuth client. The same fetch carries PDS writes made
 * through `session.fetchHandler` (N2-05), whose applyWrites bodies are at most
 * 1,000,000 bytes (§5.8), so the request cap is 1 MiB.
 */
export const OAUTH_FETCH_CAPS: PolicyCaps = Object.freeze({ maxRequestBytes: 1_048_576, maxResponseBytes: 1_048_576 });
/** The library's defaults: metadata and DPoP nonces are reused for a minute. */
export const OAUTH_METADATA_CACHE_TTL_MS = 60_000;
export const OAUTH_NONCE_CACHE_TTL_MS = 60_000;
export const DISCONNECT_REVOCATION_DRAIN_MS = 5_000;

let nextOAuthServiceId = 0;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Every code is a v1.2 contract code of /api/v1/auth/start or /oauth/callback, with its HTTP status. */
export const OAUTH_ERROR_STATUS = {
  /** AS or PDS discovery, PAR or the token request failed, the AS lacks PAR or S256, or the binding check could not resolve the identity (transient). */
  oauth_upstream: 502,
  /**
   * The callback cannot be bound to this sign-in: a missing, replayed, expired
   * or unknown state, a login-binding cookie mismatch, a malformed
   * authorization response, an issuer or subject mismatch, or a DID document
   * our identity rules reject. No session is kept.
   */
  oauth_binding_mismatch: 403,
  /** The AS redirected with an error: N3-01 answers 303 to /signin?error=denied (access_denied) or ?error=provider. */
  oauth_denied: 303,
  /** The sign-in policy refuses the DID (§5.7). */
  signin_not_allowed: 403,
  /** authorize: the handle is not a valid handle (422 fields.handle). */
  invalid_handle: 422,
  /** authorize: the handle does not resolve to an acceptable DID (422 fields.handle). */
  handle_unresolved: 422,
} as const;

export type OAuthErrorCode = keyof typeof OAUTH_ERROR_STATUS;

/**
 * The finer cause of an OAuthFlowError: for logs, and for choosing the sign-in
 * page's message (http/auth.ts). Never a response code.
 */
export type OAuthFailureReason =
  | 'state_missing'
  | 'state_unknown'
  | 'state_expired'
  | 'cookie_mismatch'
  | 'response_invalid'
  | 'issuer_mismatch'
  | 'subject_mismatch'
  | 'identity_rejected'
  | 'identity_unavailable'
  | 'as_capabilities'
  | 'upstream'
  | 'denied'
  | 'policy'
  | 'invalid_handle'
  | 'handle_unresolved';

const DEFAULT_REASON: Record<OAuthErrorCode, OAuthFailureReason> = {
  oauth_upstream: 'upstream',
  oauth_binding_mismatch: 'state_unknown',
  oauth_denied: 'denied',
  signin_not_allowed: 'policy',
  invalid_handle: 'invalid_handle',
  handle_unresolved: 'handle_unresolved',
};

export class OAuthFlowError extends Error {
  readonly status: number;
  /** The finer cause (never a response code). */
  readonly reason: OAuthFailureReason;
  constructor(
    readonly code: OAuthErrorCode,
    message: string = code,
    options?: ErrorOptions & { upstreamError?: string; reason?: OAuthFailureReason },
  ) {
    super(message, options);
    this.name = 'OAuthFlowError';
    this.status = OAUTH_ERROR_STATUS[code];
    this.reason = options?.reason ?? DEFAULT_REASON[code];
    this.upstreamError = options?.upstreamError ?? null;
  }
  /** The AS's `error` parameter, for oauth_denied. */
  readonly upstreamError: string | null;
}

/** Depth-first search of an error's `cause` chain and AggregateError members. */
export function findCause(error: unknown, pred: (e: unknown) => boolean, depth = 0): unknown {
  if (depth > 10 || error === null || error === undefined) return undefined;
  if (pred(error)) return error;
  if (error instanceof AggregateError) {
    for (const e of error.errors) {
      const hit = findCause(e, pred, depth + 1);
      if (hit !== undefined) return hit;
    }
  }
  if (typeof error === 'object' && 'cause' in error)
    return findCause((error as { cause: unknown }).cause, pred, depth + 1);
  return undefined;
}

/**
 * The library's issuer check after the code exchange (`verifyIssuer`,
 * oauth-server-agent.js:117-119): the subject's PDS names another AS. It is a
 * definite mismatch (the library has already revoked the new tokens); 0.8.10
 * reports it only as `TypeError('Issuer mismatch')`.
 */
function isIssuerMismatch(e: unknown): boolean {
  return e instanceof TypeError && e.message === 'Issuer mismatch';
}

/**
 * Map a library failure to a contract code. In the callback, an issuer
 * mismatch or an identity our rules reject is `oauth_binding_mismatch`; at
 * authorize, an identity our rules reject is `handle_unresolved` (/auth/start
 * answers 422 fields.handle). Anything else is a transient `oauth_upstream`.
 */
function classify(error: unknown, what: 'authorize' | 'callback'): OAuthFlowError {
  if (error instanceof OAuthFlowError) return error;
  if (findCause(error, isIssuerMismatch) !== undefined) {
    return new OAuthFlowError('oauth_binding_mismatch', `${what}: the DID's PDS names another authorization server`, {
      cause: error,
      reason: 'issuer_mismatch',
    });
  }
  if (findCause(error, (e) => isIdentityError(e)) !== undefined) {
    return new OAuthFlowError(
      what === 'callback' ? 'oauth_binding_mismatch' : 'handle_unresolved',
      `${what}: the DID's identity is not acceptable`,
      { cause: error, reason: 'identity_rejected' },
    );
  }
  return new OAuthFlowError('oauth_upstream', `${what} failed upstream`, { cause: error, reason: 'upstream' });
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

// ---------------------------------------------------------------------------
// Runtime: injected randomness
// ---------------------------------------------------------------------------

const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

/** A P-256 DPoP key whose scalar comes from the injected Random. */
export async function createDpopKey(algs: readonly string[], random: Random): Promise<JoseKey> {
  if (!algs.includes('ES256')) throw new Error('the authorization server does not accept ES256 DPoP proofs');
  for (let attempt = 0; attempt < 16; attempt++) {
    const d = random.bytes(32);
    const scalar = BigInt(`0x${Buffer.from(d).toString('hex')}`);
    if (scalar === 0n || scalar >= P256_ORDER) continue;
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(d);
    const pub = ecdh.getPublicKey();
    return JoseKey.fromJWK({
      kty: 'EC',
      crv: 'P-256',
      alg: 'ES256',
      d: b64url(d),
      x: b64url(pub.subarray(1, 33)),
      y: b64url(pub.subarray(33, 65)),
    });
  }
  throw new Error('could not derive a P-256 scalar from the random source');
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

export interface OAuthServiceDeps {
  db: Db;
  clock: Clock;
  random: Random;
  log: Logger;
  /** Our identity module (ModuleDeps.identity). */
  identity: IdentityResolver;
  /** N1-05; production passes it over the pinned transport. */
  policyFetch: PolicyFetch;
  box: Box;
  keyset: OAuthKeyset;
  clientMetadata: ClientMetadataDocument;
  revocations: Revocations;
  /** Called after a DID's blocked operations were moved back to queued (the outbox kick, N4-01). */
  onAccountActive?(did: string): void;
}

export interface AuthorizeOptions {
  /** SHA-256 of the `__Host-atmusic_oauth` cookie value (32 bytes). */
  bindingHash: Uint8Array;
  /** The sign-in policy (§5.7); a refused DID is `signin_not_allowed` and nothing is stored. */
  allow?: (did: string) => boolean;
  signal?: AbortSignal;
}

export interface AuthorizeResult {
  /** The authorization URL to send the browser to. */
  url: URL;
  /** The DID sign-in is for. */
  did: string;
  /** The handle sign-in started from (lowercase), or null for a DID. */
  handle: string | null;
}

export interface CallbackOptions {
  /** SHA-256 of the `__Host-atmusic_oauth` cookie the callback request carried; null when it carried none. */
  bindingHash: Uint8Array | null;
}

export interface CallbackResult {
  did: string;
  /** The DID's verified handle from the binding check's fresh resolution, or null. */
  handle: string | null;
  /** The handle sign-in started from, or null. */
  startedFrom: string | null;
  session: BoundOAuthSession;
  connection: Connection;
}

/** The OAuth session methods exposed to the rest of the Node process. */
export interface BoundOAuthSession {
  readonly did: string;
  readonly connection: Connection;
  readonly serverMetadata: OAuthSession['serverMetadata'];
  getTokenSet(refresh?: boolean | 'auto'): ReturnType<OAuthSession['getTokenSet']>;
  getTokenInfo(refresh?: boolean | 'auto'): ReturnType<OAuthSession['getTokenInfo']>;
  fetchHandler(pathname: string, init?: RequestInit): Promise<Response>;
}

export interface RevokeOptions {
  /** Evaluated under the DID's lock right before anything is revoked; true skips the revoke. */
  unless?: () => boolean;
}

export type RevokeOutcome = 'revoked' | 'superseded' | 'skipped';

export interface OAuthService {
  readonly stateStore: OAuthStateStore;
  readonly sessionStore: OAuthSessionStore;
  authorize(input: string, options: AuthorizeOptions): Promise<AuthorizeResult>;
  callback(params: URLSearchParams, options: CallbackOptions): Promise<CallbackResult>;
  /** The DID's session, refreshed when stale (`refresh: true` forces it, `false` never refreshes). */
  restore(did: string, refresh?: boolean | 'auto'): Promise<BoundOAuthSession>;
  /**
   * Revoke the DID's current session upstream (best effort), delete it locally
   * (journaled) if it is still the current session, then set `signed_out` and
   * block queued operations unless a newer session exists. `superseded`: a
   * concurrent sign-in stored a newer session, which is kept; `skipped`:
   * `unless()` was true and nothing was done.
   */
  revoke(did: string, options?: RevokeOptions, connection?: Connection): Promise<RevokeOutcome>;
  /** Delete local grant state synchronously and return its revocation copy. */
  disconnectLocal(did: string): { session: NodeSavedSession | undefined; commit: () => void };
  /** Best-effort upstream revocation of the captured disconnect grant. */
  revokeDisconnected(
    did: string,
    session: NodeSavedSession | undefined,
  ): Promise<'unconfirmed' | 'not_attempted' | 'failed'>;
  scheduleDisconnectedRevoke(did: string, session: NodeSavedSession | undefined): void;
  /** `oauth_store_degraded` (§5.5). */
  degraded(): boolean;
  /** Retry the held session writes; true when none is left. */
  flush(): boolean;
  /** The expiry-sweep step for oauth_states. */
  sweepExpiredStates(nowMs?: number): number;
  /** Probe a captured grant after sign-out without exposing the OAuth library session. */
  probeRefresh(saved: NodeSavedSession): Promise<void>;
  drainPendingRevocations(): Promise<void>;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

type CacheValue<K extends 'authorizationServerMetadataCache' | 'protectedResourceMetadataCache'> = Exclude<
  Awaited<ReturnType<NonNullable<NodeOAuthClientOptions[K]>['get']>>,
  undefined
>;
type AsMetadata = CacheValue<'authorizationServerMetadataCache'>;
type RsMetadata = CacheValue<'protectedResourceMetadataCache'>;

const refusingHandleResolver = {
  resolve(): Promise<never> {
    return Promise.reject(new Error('handle resolution goes through the identity adapter'));
  },
};

export function createOAuthService(deps: OAuthServiceDeps): OAuthService {
  const { db, clock, random, log } = deps;
  const stateStore = new OAuthStateStore({ db, clock, box: deps.box, log });
  const sessionStore = new OAuthSessionStore({ db, clock, box: deps.box, log, revocations: deps.revocations });
  const pendingRevocations = new Set<Promise<void>>();

  const assertLive = (connection: Connection): void => {
    if (connection.ended) throw new EndedOAuthFlowError();
  };

  /** One scoped entry point for all work that belongs to a DID connection. */
  async function withConnection<T>(
    did: string,
    fn: (connection: Connection) => Promise<T> | T,
    connection = sessionStore.current(did),
  ): Promise<T> {
    if (connection.did !== did) throw new TypeError('OAuth connection DID mismatch');
    connection.flows++;
    try {
      assertLive(connection);
      // Each operation checks its own awaited effects; revoke may end this connection intentionally.
      return await oauthConnectionFlow.run(connection, () => fn(connection));
    } finally {
      connection.flows--;
      sessionStore.finish(connection);
    }
  }

  function bindSession(session: OAuthSession, connection: Connection): BoundOAuthSession {
    const call = <T>(fn: () => Promise<T>): Promise<T> =>
      withConnection(
        session.did,
        async () => {
          const value = await fn();
          assertLive(connection);
          return value;
        },
        connection,
      ).catch((error: unknown) => {
        if (connection.ended) throw new EndedOAuthFlowError();
        throw error;
      });
    const getTokenSet = (session as unknown as { getTokenSet: BoundOAuthSession['getTokenSet'] }).getTokenSet.bind(
      session,
    );
    return {
      did: session.did,
      connection,
      get serverMetadata() {
        assertLive(connection);
        return session.serverMetadata;
      },
      getTokenSet: (refresh = 'auto') => call(() => getTokenSet(refresh)),
      getTokenInfo: (refresh) => call(() => session.getTokenInfo(refresh)),
      // A request that has left can no longer be taken back. Its answer stays valid after a disconnect, or a
      // record that was written would count as never sent. Only a refusal, which wrote nothing, is dropped.
      fetchHandler: (pathname, init) =>
        withConnection(
          session.did,
          async () => {
            const response = await session.fetchHandler(pathname, init);
            if (response.status >= 400 && response.status < 500) assertLive(connection);
            return response;
          },
          connection,
        ).catch((error: unknown) => {
          // The library wraps a network failure, after which nobody knows whether the PDS has written.
          if (connection.ended && findCause(error, (e) => e instanceof TransportError) === undefined) {
            throw new EndedOAuthFlowError();
          }
          throw error;
        }),
    };
  }

  const onSessionUpdated = (sub: string): void => {
    if (outsideConnection(sub)) return;
    try {
      const now = clock.nowMs();
      let unblocked = 0;
      db.tx(() => {
        db.run(
          "UPDATE accounts SET oauth_status = 'active', updated_at_ms = ? WHERE did = ? AND oauth_status != 'active'",
          now,
          sub,
        );
        unblocked = db.run(
          "UPDATE operations SET state = 'queued', updated_at_ms = ? WHERE did = ? AND state = 'blocked'",
          now,
          sub,
        ).rowsWritten;
      });
      // The timer this starts serves every account, so it must not keep this connection (and its end) as its context.
      if (unblocked > 0) oauthConnectionFlow.exit(() => replacingSession.exit(() => deps.onAccountActive?.(sub)));
    } catch (error) {
      // A hook must never fail the library's store path (that would revoke the new tokens).
      log.log('error', 'oauth_session_hook_failed', { did: sub, hook: 'updated', error: errorClass(error) });
    }
  };

  const markSessionLost = (sub: string, cause: unknown): void => {
    try {
      const now = clock.nowMs();
      db.tx(() => {
        db.run(
          "UPDATE accounts SET oauth_status = 'reauth_required', updated_at_ms = ? WHERE did = ? AND oauth_status = 'active'",
          now,
          sub,
        );
        db.run(
          "UPDATE operations SET state = 'blocked', updated_at_ms = ? WHERE did = ? AND state = 'queued'",
          now,
          sub,
        );
      });
      log.log('warn', 'oauth_session_deleted', { did: sub, cause: errorClass(cause) });
    } catch (error) {
      log.log('error', 'oauth_session_hook_failed', { did: sub, hook: 'deleted', error: errorClass(error) });
    }
  };

  const onSessionDeleted = (sub: string, cause: unknown): void => {
    if (outsideConnection(sub)) return;
    if (replacingSession.getStore()?.did === sub) {
      log.log('info', 'oauth_session_replaced', { did: sub });
      return;
    }
    markSessionLost(sub, cause);
    // A running callback may still store a session; without one the connection ends here.
    const connection = oauthConnectionFlow.getStore();
    if (connection?.callbacks === 0) sessionStore.end(connection);
  };

  const markSignedOut = (did: string): void => {
    const now = clock.nowMs();
    db.tx(() => {
      db.run("UPDATE accounts SET oauth_status = 'signed_out', updated_at_ms = ? WHERE did = ?", now, did);
      db.run("UPDATE operations SET state = 'blocked', updated_at_ms = ? WHERE did = ? AND state = 'queued'", now, did);
    });
  };

  const serviceId = ++nextOAuthServiceId;
  const connectionIds = new WeakMap<Connection, number>();
  let nextConnectionId = 0;
  const didLock = (did: string) => `@atproto-oauth-client-${did}`;
  const scopedRequestLock: NonNullable<NodeOAuthClientOptions['requestLock']> = (name, fn) => {
    const replacement = replacingSession.getStore();
    const replacing = replacement !== undefined && name === didLock(replacement.did);
    if (replacing && replacement.locked) return fn();
    const connection = oauthConnectionFlow.getStore();
    let scope = 'unbound';
    if (connection !== undefined) {
      let id = connectionIds.get(connection);
      if (id === undefined) {
        id = ++nextConnectionId;
        connectionIds.set(connection, id);
      }
      scope = `connection-${id}`;
    }
    const lock = `@atmusic-oauth-service-${serviceId}-${scope}:${name}`;
    if (!replacing) return requestLocalLock(lock, fn);
    return new Promise((resolve) => {
      void requestLocalLock(lock, () => {
        replacement.locked = true;
        resolve(Promise.resolve().then(fn));
        return replacement.ended.promise;
      });
    });
  };
  const nonceValues = new ClockTtlStore<string>(clock, OAUTH_NONCE_CACHE_TTL_MS);
  // A PAR nonce is needed by the later callback, which gets a new connection client.
  // The value is server-scoped, while writes from an ended connection are discarded.
  const dpopNonceCache: NonNullable<NodeOAuthClientOptions['dpopNonceCache']> = {
    get: (key) => nonceValues.get(key),
    set: (key, value) => {
      if (!oauthConnectionFlow.getStore()?.ended) nonceValues.set(key, value);
    },
    del: (key) => nonceValues.del(key),
  };
  const options: NodeOAuthClientOptions = {
    clientMetadata: deps.clientMetadata,
    keyset: deps.keyset.keyset,
    responseMode: 'query',
    stateStore,
    sessionStore,
    requestLock: scopedRequestLock,
    identityResolver: createOAuthIdentityResolver(deps.identity),
    handleResolver: refusingHandleResolver as unknown as NonNullable<NodeOAuthClientOptions['handleResolver']>,
    fetch: async (input, init) => {
      const token = oauthConnectionFlow.getStore();
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (headers.has('authorization') && token?.ended) throw new EndedOAuthFlowError();
      return bindPolicyFetch(deps.policyFetch, OAUTH_FETCH_CAPS)(input, init);
    },
    runtimeImplementation: {
      requestLock: scopedRequestLock,
      createKey: (algs) => createDpopKey(algs, random),
      getRandomValues: (length) => random.bytes(length),
      digest: (bytes, algorithm) => new Uint8Array(createHash(algorithm.name).update(bytes).digest()),
    },
    onSessionUpdated,
    onSessionDeleted,
  };
  const makeClient = (): NodeOAuthClient =>
    new NodeOAuthClient({
      ...options,
      fetch: options.fetch, // named for the bundle check, which doesn't look inside a spread
      authorizationServerMetadataCache: new ClockTtlStore<AsMetadata>(clock, OAUTH_METADATA_CACHE_TTL_MS),
      protectedResourceMetadataCache: new ClockTtlStore<RsMetadata>(clock, OAUTH_METADATA_CACHE_TTL_MS),
      dpopNonceCache,
    });
  const client = makeClient();
  const clients = new WeakMap<Connection, NodeOAuthClient>();
  const clientFor = (connection: Connection): NodeOAuthClient => {
    let scoped = clients.get(connection);
    if (scoped === undefined) {
      scoped = makeClient();
      clients.set(connection, scoped);
    }
    return scoped;
  };

  /**
   * The connection-scoped library request lock (session-getter.js: every getSession,
   * so every refresh, runs under `@atproto-oauth-client-${sub}`). Holding it keeps
   * a refresh from rotating the tokens between our snapshot and our conditional
   * delete, and from overlapping a sign-in that replaces the session.
   */
  const withDidLock = <T>(did: string, fn: () => Promise<T>): Promise<T> =>
    Promise.resolve(scopedRequestLock(didLock(did), fn));

  /**
   * Revoke the DID's current session upstream (best effort) and delete it
   * locally only if it is still the current session afterwards. Call under
   * withDidLock.
   */
  async function revokeCurrent(did: string): Promise<ConditionalDeleteOutcome> {
    const snap = sessionStore.snapshot(did);
    const saved = snap.session;
    if (saved !== undefined) {
      try {
        const dpopKey = await JoseKey.fromJWK(saved.dpopJwk);
        const server = await client.serverFactory.fromIssuer(saved.tokenSet.iss, saved.authMethod, dpopKey);
        await server.revoke(saved.tokenSet.access_token);
      } catch (error) {
        log.log('warn', 'oauth_revoke_failed', { did, error: errorClass(error) });
      }
    }
    const outcome = sessionStore.delIfUnchanged(snap);
    if (outcome === 'superseded') log.log('info', 'oauth_revoke_superseded', { did });
    return outcome;
  }

  async function revokeDisconnected(
    did: string,
    saved: NodeSavedSession | undefined,
  ): Promise<'unconfirmed' | 'not_attempted' | 'failed'> {
    if (saved === undefined) return 'not_attempted';
    try {
      const dpopKey = await JoseKey.fromJWK(saved.dpopJwk);
      const server = await client.serverFactory.fromIssuer(saved.tokenSet.iss, saved.authMethod, dpopKey);
      await server.revoke(saved.tokenSet.access_token);
      return 'unconfirmed';
    } catch (error) {
      log.log('warn', 'oauth_revoke_failed', { did, error: errorClass(error) });
      return 'failed';
    }
  }

  function scheduleDisconnectedRevoke(did: string, saved: NodeSavedSession | undefined): void {
    let pending!: Promise<void>;
    pending = revokeDisconnected(did, saved)
      .then((outcome) => {
        log.log('info', 'account_disconnect_revocation', { did, upstreamOutcome: outcome });
      })
      .catch((error) => {
        log.log('warn', 'account_disconnect_revocation', { did, upstreamOutcome: 'failed', error: errorClass(error) });
      })
      .then(() => {
        pendingRevocations.delete(pending);
      });
    pendingRevocations.add(pending);
  }

  /** The binding check's revocation of the session this callback just stored. */
  async function revokeNewSession(did: string, connection: Connection): Promise<void> {
    if (connection.ended) return;
    const outcome = await withDidLock(did, async () => {
      if (connection.ended) return 'superseded';
      const snap = sessionStore.snapshot(did);
      const saved = snap.session;
      if (saved === undefined) return 'absent';
      try {
        const dpopKey = await JoseKey.fromJWK(saved.dpopJwk);
        const server = await client.serverFactory.fromIssuer(saved.tokenSet.iss, saved.authMethod, dpopKey);
        await server.revoke(saved.tokenSet.access_token);
      } catch (error) {
        log.log('warn', 'oauth_revoke_failed', { did, error: errorClass(error) });
      }
      if (connection.ended) return 'superseded';
      return sessionStore.delIfUnchanged(snap);
    });
    if (connection.ended) return;
    if (outcome === 'deleted') {
      markSessionLost(did, new Error('binding check'));
    }
  }

  async function authorize(input: string, o: AuthorizeOptions): Promise<AuthorizeResult> {
    if (!(o?.bindingHash instanceof Uint8Array) || o.bindingHash.length !== 32) {
      throw new TypeError('authorize needs the 32-byte SHA-256 of the login-binding cookie');
    }
    let did: string;
    let handle: string | null = null;
    try {
      if (typeof input === 'string' && input.startsWith('did:')) {
        if (!isResolvableDid(input)) throw new OAuthFlowError('invalid_handle', 'not a resolvable DID');
        did = input;
      } else {
        handle = normalizeHandleInput(input);
        did = await deps.identity.resolveHandle(handle);
      }
    } catch (error) {
      if (error instanceof OAuthFlowError) throw error;
      if (isIdentityError(error, 'invalid_handle'))
        throw new OAuthFlowError('invalid_handle', 'invalid handle', { cause: error });
      if (isIdentityError(error))
        throw new OAuthFlowError('handle_unresolved', 'the handle does not resolve', { cause: error });
      throw new OAuthFlowError('oauth_upstream', 'handle resolution failed', { cause: error });
    }
    return withConnection(did, async (connection) => {
      const activeClient = clientFor(connection);
      if (o.allow && !o.allow(did)) {
        throw new OAuthFlowError('signin_not_allowed', 'the sign-in policy refuses this DID');
      }
      if (handle !== null) {
        try {
          const identity = await deps.identity.resolveDid(did, { fresh: true, resolvedFrom: handle });
          assertLive(connection);
          if (identity.handle !== handle) {
            throw new OAuthFlowError('handle_unresolved', 'the DID document does not claim the handle');
          }
        } catch (error) {
          if (connection.ended) throw new EndedOAuthFlowError();
          if (error instanceof OAuthFlowError) throw error;
          if (isIdentityError(error))
            throw new OAuthFlowError('handle_unresolved', 'the DID document does not claim the handle', {
              cause: error,
            });
          throw new OAuthFlowError('oauth_upstream', 'identity lookup failed', { cause: error });
        }
      }

      // Capabilities first: an AS without PAR or S256 PKCE is refused before any state exists.
      let metadata: Awaited<ReturnType<NodeOAuthClient['oauthResolver']['resolveFromIdentity']>>['metadata'];
      try {
        ({ metadata } = await activeClient.oauthResolver.resolveFromIdentity(did, { signal: o.signal }));
        assertLive(connection);
      } catch (error) {
        if (connection.ended) throw new EndedOAuthFlowError();
        throw classify(error, 'authorize');
      }
      if (!metadata.pushed_authorization_request_endpoint) {
        throw new OAuthFlowError('oauth_upstream', 'the authorization server does not support PAR', {
          reason: 'as_capabilities',
        });
      }
      if (!(metadata.code_challenge_methods_supported ?? []).includes('S256')) {
        throw new OAuthFlowError('oauth_upstream', 'the authorization server does not support S256 PKCE', {
          reason: 'as_capabilities',
        });
      }

      const flow = b64url(random.bytes(16));
      const appState = encodeAppState({ v: 1, flow, binding: Buffer.from(o.bindingHash).toString('hex'), did, handle });
      let url: URL;
      try {
        url = await activeClient.authorize(did, { state: appState, signal: o.signal });
        assertLive(connection);
      } catch (error) {
        stateStore.discardFlow(flow);
        if (connection.ended) throw new EndedOAuthFlowError();
        throw classify(error, 'authorize');
      }
      stateStore.forgetFlow(flow);
      log.log('info', 'oauth_authorize', { did });
      return { url, did, handle };
    });
  }

  async function callback(params: URLSearchParams, o: CallbackOptions): Promise<CallbackResult> {
    const stateKey = params.get('state');
    if (stateKey === null || stateKey === '') {
      throw new OAuthFlowError('oauth_binding_mismatch', 'missing state', { reason: 'state_missing' });
    }
    const seen = stateStore.inspect(stateKey);
    if (seen.status !== 'ok') {
      throw seen.status === 'expired'
        ? new OAuthFlowError('oauth_binding_mismatch', 'expired state', { reason: 'state_expired' })
        : new OAuthFlowError('oauth_binding_mismatch', 'unknown state', { reason: 'state_unknown' });
    }
    const expected = seen.app;
    const finish = async (connection: Connection): Promise<CallbackResult> => {
      assertLive(connection);
      const activeClient = clientFor(connection);
      connection.callbacks++;
      try {
        if (
          o.bindingHash === null ||
          !(o.bindingHash instanceof Uint8Array) ||
          !sameBytes(seen.binding, o.bindingHash)
        ) {
          stateStore.del(stateKey);
          throw new OAuthFlowError('oauth_binding_mismatch', 'the login-binding cookie does not match this sign-in', {
            reason: 'cookie_mismatch',
          });
        }

        const replacement: Replacement = { did: expected.did, locked: false, ended: Promise.withResolvers<void>() };
        let result: Awaited<ReturnType<NodeOAuthClient['callback']>>;
        try {
          result = await replacingSession.run(replacement, () => activeClient.callback(params));
          connection.signIns++;
          assertLive(connection);
        } catch (error) {
          if (connection.ended) {
            throw new OAuthFlowError('oauth_binding_mismatch', 'ended authorization flow', { reason: 'state_unknown' });
          }
          // The store refused the session, and the library revoked it.
          const other = findCause(error, (e) => e instanceof OtherAccountError);
          if (other instanceof OtherAccountError) {
            log.log('warn', 'oauth_binding_mismatch', { did: other.did, reason: 'subject' });
            throw new OAuthFlowError('oauth_binding_mismatch', other.message, {
              cause: error,
              reason: 'subject_mismatch',
            });
          }
          const upstreamError = params.get('error');
          if (upstreamError !== null && error instanceof OAuthCallbackError && error.cause === undefined) {
            throw new OAuthFlowError('oauth_denied', 'the authorization server refused the request', {
              cause: error,
              upstreamError,
            });
          }
          if (error instanceof OAuthCallbackError && error.cause === undefined) {
            throw new OAuthFlowError('oauth_binding_mismatch', error.message, {
              cause: error,
              reason: error.message === 'Issuer mismatch' ? 'issuer_mismatch' : 'response_invalid',
            });
          }
          throw classify(error, 'callback');
        } finally {
          replacement.ended.resolve();
        }
        const session = result.session;
        const sub = session.did;

        let identity: ResolvedIdentity;
        try {
          identity = await deps.identity.resolveDid(sub, { fresh: true });
          assertLive(connection);
        } catch (error) {
          if (connection.ended) {
            throw new OAuthFlowError('oauth_binding_mismatch', 'ended authorization flow', { reason: 'state_unknown' });
          }
          if (isIdentityError(error)) {
            log.log('warn', 'oauth_binding_mismatch', { did: sub, reason: 'identity' });
            await revokeNewSession(sub, connection);
            assertLive(connection);
            throw new OAuthFlowError('oauth_binding_mismatch', "the DID's identity is not acceptable", {
              cause: error,
              reason: 'identity_rejected',
            });
          }
          log.log('warn', 'oauth_binding_check_unavailable', { did: sub, error: errorClass(error) });
          throw new OAuthFlowError('oauth_upstream', 'the identity could not be resolved; the new session is kept', {
            cause: error,
            reason: 'identity_unavailable',
          });
        }
        let issuer: string;
        try {
          issuer = (await activeClient.oauthResolver.getResourceServerMetadata(identity.pds, { noCache: true })).issuer;
          assertLive(connection);
        } catch (error) {
          if (connection.ended) {
            throw new OAuthFlowError('oauth_binding_mismatch', 'ended authorization flow', { reason: 'state_unknown' });
          }
          log.log('warn', 'oauth_binding_check_unavailable', { did: sub, error: errorClass(error) });
          throw new OAuthFlowError('oauth_upstream', "the PDS's authorization server could not be resolved", {
            cause: error,
            reason: 'identity_unavailable',
          });
        }
        if (issuer !== session.serverMetadata.issuer) {
          log.log('warn', 'oauth_binding_mismatch', { did: sub, reason: 'issuer' });
          await revokeNewSession(sub, connection);
          assertLive(connection);
          throw new OAuthFlowError('oauth_binding_mismatch', "the DID's PDS names another authorization server", {
            reason: 'issuer_mismatch',
          });
        }
        log.log('info', 'oauth_signed_in', { did: sub });
        return {
          did: sub,
          handle: identity.handle,
          startedFrom: expected.handle,
          session: bindSession(session, connection),
          connection,
        };
      } finally {
        connection.callbacks--;
        settlePendingSignOut(connection);
      }
    };
    // One callback at a time: each replaces the session before it, and may have to revoke its own.
    return withConnection(expected.did, (connection) =>
      Promise.resolve(scopedRequestLock('callback', () => finish(connection))),
    );
  }

  /** A callback ended: apply only the sign-out deferred by this connection. */
  function settlePendingSignOut(connection: Connection): void {
    if (connection.ended || connection.callbacks > 0 || !connection.signOutPending) return;
    connection.signOutPending = false;
    if (sessionStore.has(connection.did)) return;
    markSignedOut(connection.did);
    log.log('info', 'oauth_revoked', { did: connection.did, deferred: true });
  }

  async function revoke(did: string, o: RevokeOptions = {}, connection?: Connection): Promise<RevokeOutcome> {
    return withConnection(
      did,
      (active) => {
        const { signIns } = active;
        return withDidLock(did, async () => {
          if (o.unless?.() === true) return 'skipped';
          // A sign-in stored a new session while this waited; that one is not meant. If the sign-in still
          // fails, no session is left and the sign-out applies (settlePendingSignOut).
          if (active.signIns !== signIns) {
            if (active.callbacks > 0) active.signOutPending = true;
            return 'superseded';
          }
          const outcome = await revokeCurrent(did);
          if (active.ended) return 'superseded';
          if (outcome === 'superseded' || sessionStore.has(did)) return 'superseded';
          if (active.callbacks > 0) {
            active.signOutPending = true;
            return 'revoked';
          }
          sessionStore.end(active);
          markSignedOut(did);
          log.log('info', 'oauth_revoked', { did });
          return 'revoked';
        });
      },
      connection,
    );
  }

  return {
    stateStore,
    sessionStore,
    authorize,
    callback,
    restore: (did, refresh = 'auto') =>
      withConnection(did, async (connection) => {
        const session = await clientFor(connection).restore(did, refresh);
        assertLive(connection);
        if (!sessionStore.has(did)) throw new OAuthFlowError('oauth_upstream', 'the local connection was removed');
        return bindSession(session, connection);
      }),
    revoke,
    disconnectLocal: (did) => sessionStore.disconnect(did),
    revokeDisconnected,
    scheduleDisconnectedRevoke,
    probeRefresh: async (saved) => {
      const dpopKey = await JoseKey.fromJWK(saved.dpopJwk);
      const server = await client.serverFactory.fromIssuer(saved.tokenSet.iss, saved.authMethod, dpopKey);
      await server.refresh(saved.tokenSet);
    },
    drainPendingRevocations: async () => {
      if (pendingRevocations.size === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const drained = await Promise.race([
        Promise.all([...pendingRevocations]).then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), DISCONNECT_REVOCATION_DRAIN_MS);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (!drained) log.log('warn', 'oauth_revocation_drain_timeout', { pending: pendingRevocations.size });
    },
    degraded: () => sessionStore.degraded(),
    flush: () => sessionStore.flush(),
    sweepExpiredStates: (nowMs) => stateStore.sweepExpired(nowMs),
  };
}
