// N3-01: the auth routes (ADR 0005 §5.3, §5.5–§5.7, §14.5; contract v1.2).
//
// Every test mounts the real auth feature (worker/src/http/auth.ts and
// http/oauth-docs.ts over bff/*) in the real Node composition through
// test/node/support/app.ts, and drives it over HTTP against local fakes only:
// the fake OAuth AS (as.test), a fake PDS whose accounts take DPoP tokens, the
// fake PLC directory and the fake DoH resolver, all behind one router
// transport. The fake AS fetches our client metadata and JWKS from the running
// app itself (music.example.test routes back into it), so every
// private_key_jwt assertion is verified against what /oauth/jwks.json serves.
// Faults are injected only in front of that transport. The clock is frozen at
// 2026-01-15T12:00:00Z (fixedClock, and Date for the OAuth library's iat).
// Assertions are on HTTP status, headers and bodies (checked against
// api/openapi.yaml), the database rows, the revocation journal and the fakes'
// call logs and revocations.

import { AsyncResource } from 'node:async_hooks';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityError } from '@atmusic/atproto/identity/resolver';
import type { DeadlineTimer } from '@atmusic/atproto/net/safe-fetch';
import { FakeDoh } from '@atmusic/atproto/test-support/fake-doh';
import { FakeOAuthAs } from '@atmusic/atproto/test-support/fake-oauth-as';
import { FakePds } from '@atmusic/atproto/test-support/fake-pds';
import { FakePlc } from '@atmusic/atproto/test-support/fake-plc';
import { fixtureKeys } from '@atmusic/atproto/test-support/keys';
import { type FixtureTransport, routerTransport } from '@atmusic/atproto/test-support/router-transport';
import { SignedRepo } from '@atmusic/atproto/test-support/signed-repo';
import { FIXTURE_PREFIX } from '@atmusic/core/namespace';
import { type FixedClock, fixedClock } from '@atmusic/core/test-support/clock';
import { seededRandom } from '@atmusic/core/test-support/random';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRevocations } from '../../../src/app/revocations';
import { buildClientMetadata } from '../../../src/bff/client-metadata';
import { EndedOAuthFlowError } from '../../../src/bff/oauth-stores';
import { reconcileSignInPolicy, type SignInPolicy } from '../../../src/bff/reconcile';
import { createWebSessions, SESSION_RENEW_AFTER_MS, type WebSessions } from '../../../src/bff/sessions';
import { createAppPassword, revokeAppPassword } from '../../../src/credentials/app-passwords';
import { createLastfmApp } from '../../../src/credentials/lastfm-apps';
import { createAuthorizedToken, createSession } from '../../../src/credentials/lastfm-auth';
import { createLbToken } from '../../../src/credentials/lb-tokens';
import { createBox, oauthStateAad } from '../../../src/crypto/box';
import { hashTokenHex } from '../../../src/crypto/tokens';
import type { Db } from '../../../src/do/db';
import { applyRecordProof } from '../../../src/do/write/apply-record';
import { saveLink } from '../../../src/forward/links';
import { authFeature } from '../../../src/http/auth';
import { credentialsFeature } from '../../../src/http/credentials';
import { importsFeature } from '../../../src/http/imports';
import { lastfmAuthFeature } from '../../../src/http/lastfm-authorize';
import { linksFeature } from '../../../src/http/links';
import { writesFeature } from '../../../src/http/writes';
import type { Feature } from '../../../src/node/compose';
import type { NodeEnv } from '../../../src/node/config';
import { TransportError } from '../../../src/node/pinned-transport';
import { pullWriterAvailability } from '../../../src/node/pull-writer-availability';
import type { Secrets } from '../../../src/node/secrets';
import type { SqliteDb } from '../../../src/node/sqlite-db';
import { enqueueBatchListenDelete } from '../../../src/outbox/batch-delete-ops';
import { enqueueScrobbleDelete } from '../../../src/outbox/delete-ops';
import { PdsXrpc, sessionWriter } from '../../../src/outbox/pds-writer';
import { outboxExtension, runOutbox } from '../../../src/outbox/runner';
import { enqueueScrobbleCreates } from '../../../src/outbox/scrobble-ops';
import { enqueueSettings } from '../../../src/outbox/settings-ops';
import { stagePullPage } from '../../../src/sync/pull-staging';
import { writePullSlice } from '../../../src/sync/pull-writer';
import { checkResponse } from '../../acceptance/support/openapi';
import { proofAt } from '../../write/support';
import {
  closeApps,
  startApp,
  TEST_PUBLIC_ORIGIN,
  TEST_SIGNIN_DID,
  type TestApp,
  testJwk,
  testSecrets,
} from '../support/app';

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
const PDS_HOST = 'pds.example.test';
const APP_HOST = new URL(TEST_PUBLIC_ORIGIN).host;
const ALICE = TEST_SIGNIN_DID;
const BOB = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const SCROBBLE = `${FIXTURE_PREFIX}.scrobble`;
const OUTBOX_TEST_PREFIX = 'org.example.music';
const OUTBOX_TEST_PUBLICATION_REF = `sha256:${'d'.repeat(64)}`;
const BINDING_COOKIE = '__Host-atmusic_oauth';
const SESSION_COOKIE = '__Host-atmusic_session';
const CLEAR_BINDING = `${BINDING_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
const CLEAR_SESSION = `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
const BINDING_SET = /^__Host-atmusic_oauth=[0-9a-f]{64}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=600$/;
/** What a browser sends on the authorization server's top-level redirect. */
const PAGE_LOAD = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'sec-fetch-mode': 'navigate',
};
const SESSION_SET = /^__Host-atmusic_session=[0-9a-f]{64}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=2592000$/;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});
afterEach(async () => {
  await closeApps();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// The world

interface User {
  did: string;
  handle: string;
  repo: SignedRepo;
}

interface WorldOptions {
  /** The sign-in policy object the feature reads (mutable by the test); default the configuration's. */
  signIn?: SignInPolicy;
  /** Explicit test-only configuration overrides (e.g. a synthetic open publication gate). */
  env?: NodeEnv;
  /** Mount the outbox extension with writers over the feature's OAuth service. */
  outbox?: boolean;
  /** Mount cookie mutation routes for the body/disconnect race table. */
  cookieMutations?: boolean;
  /** Wraps the database compose gets (to record writes). */
  wrapDb?: (db: SqliteDb) => Db;
  timer?: DeadlineTimer;
  /** Replaces the kick of the outbox timer after a sign-in unblocked operations. */
  onAccountActive?: () => void;
}

interface Body {
  status: number;
  headers: Headers;
  body: unknown;
  cookies: string[];
}

async function read(res: Response): Promise<Body> {
  const text = await res.text();
  const type = res.headers.get('content-type') ?? '';
  return {
    status: res.status,
    headers: res.headers,
    body: text !== '' && type.startsWith('application/json') ? JSON.parse(text) : text,
    cookies: res.headers.getSetCookie(),
  };
}

/** GET with exactly these headers: fetch() always sends its own `sec-fetch-mode: cors`. */
function rawGet(app: TestApp, path: string, headers: Record<string, string>): Promise<Body> {
  return new Promise((resolve, reject) => {
    get(`${app.url}${path}`, { headers }, (res) => {
      const answer = new Headers();
      for (const [name, values] of Object.entries(res.headersDistinct)) {
        for (const value of values ?? []) answer.append(name, value);
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        resolve(read(new Response(Buffer.concat(chunks), { status, headers: answer })));
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

/** The value a Set-Cookie list installs for `name` (non-empty), or null. */
function cookieValue(cookies: readonly string[], name: string): string | null {
  for (const c of cookies) {
    const m = new RegExp(`^${name}=([^;]*);`).exec(c);
    if (m !== null && m[1] !== '') return m[1] as string;
  }
  return null;
}

function contract(method: string, path: string, r: Body): string {
  return checkResponse(method, path, { status: r.status, headers: r.headers, body: r.body });
}

async function world(o: WorldOptions = {}) {
  const clock: FixedClock = fixedClock();
  const keys = await fixtureKeys();
  const as = new FakeOAuthAs({ clock, random: seededRandom(101) });
  const pds = new FakePds(PDS_HOST, { clock, authorizationServer: as });
  const plc = new FakePlc();
  const doh = new FakeDoh();
  const revocations = new MemoryRevocations(clock);
  const secrets: Secrets = testSecrets();

  let app: TestApp | null = null;
  /** The fake AS fetches our documents from the running app. */
  const self = async (req: Request): Promise<Response> => {
    if (app === null) throw new Error('the app is not running yet');
    const url = new URL(req.url);
    return app.fetch(`${url.pathname}${url.search}`, { method: req.method });
  };
  const router = routerTransport({ pds: [pds], plc, doh, hosts: { [as.host]: as.fetch, [APP_HOST]: self } });
  as.connect(router);
  const state = {
    /** Answer a request instead of the router (a Response promise), or null to pass it on. */
    intercept: null as ((req: Request) => Promise<Response> | null) | null,
    forward: (req: Request) => router(req),
  };
  const transport: FixtureTransport = Object.assign((req: Request) => state.intercept?.(req) ?? router(req), {
    fixture: true as const,
    calls: router.calls,
    hostnames: router.hostnames,
  });

  const makeFeatures = async (): Promise<Feature[]> => {
    const features: Feature[] = [
      await authFeature(secrets, {
        revocations,
        ...(o.signIn === undefined ? {} : { signIn: o.signIn }),
        ...(o.timer === undefined ? {} : { timer: o.timer }),
        ...(o.onAccountActive === undefined ? {} : { onAccountActive: o.onAccountActive }),
      }),
    ];
    if (o.cookieMutations === true) {
      let routeSessions: Pick<WebSessions, 'lookupCookieHeader' | 'renew'> | null = null;
      const sessions: Pick<WebSessions, 'lookupCookieHeader' | 'renew'> = {
        lookupCookieHeader: (cookie) => {
          if (routeSessions === null) throw new Error('cookie sessions are not composed');
          return routeSessions.lookupCookieHeader(cookie);
        },
        renew: (session) => {
          if (routeSessions === null) throw new Error('cookie sessions are not composed');
          return routeSessions.renew(session);
        },
      };
      features.push({
        name: 'cookie-body-test-sessions',
        services(context) {
          routeSessions = createWebSessions({
            db: context.deps.db,
            clock: context.deps.clock,
            random: context.deps.random,
            revocations,
          });
          return {};
        },
      });
      features.push(
        credentialsFeature({ revocations, sessions }),
        lastfmAuthFeature({ revocations }),
        linksFeature({ revocations, sessions }),
        writesFeature({ sessions: () => sessions }),
        importsFeature({ sessions, diskLow: () => false, freeBytes: () => 1n << 40n }),
      );
    }
    if (o.outbox === true) {
      features.push({
        name: 'outbox',
        extensions: [
          outboxExtension({
            writers: {
              writerFor: async (did) => {
                if (app === null) return null;
                const oauth = app.composed.app.auth.oauth;
                const session = await oauth.restore(did);
                const { scope } = await session.getTokenInfo();
                return { ...sessionWriter(session, () => oauth.sessionStore.has(did)), scope };
              },
            },
          }),
        ],
      });
    }
    return features;
  };
  const start = async () =>
    startApp({
      features: await makeFeatures(),
      transport,
      clock,
      secrets,
      random: seededRandom(0x5eed),
      ...(o.env === undefined ? {} : { env: o.env }),
      ...(o.wrapDb === undefined ? {} : { wrapDb: o.wrapDb }),
    });
  app = await start();
  let running: TestApp = app;

  const w = {
    get app() {
      return running;
    },
    get db() {
      return running.db;
    },
    async restart() {
      await running.close();
      running = await start();
      app = running;
    },
    async runOutbox() {
      const oauth = running.composed.app.auth.oauth;
      return runOutbox(
        {
          ...running.composed.core.deps,
          writers: {
            writerFor: async (did) => {
              const session = await oauth.restore(did);
              const { scope } = await session.getTokenInfo();
              return { ...sessionWriter(session, () => oauth.sessionStore.has(did)), scope };
            },
          },
        },
        clock.nowMs(),
      );
    },
    clock,
    as,
    pds,
    plc,
    doh,
    key: keys.alice,
    revocations,
    secrets,
    state,
    /** Every request the router answered (the fakes and the AS's fetches of our documents). */
    calls: router.calls,
    advance(ms: number) {
      clock.advance(ms);
      vi.setSystemTime(clock.nowMs());
    },
    async addUser(did: string, name: string): Promise<User> {
      const handle = `${name}.test`;
      const repo = new SignedRepo(did, keys.alice, { clock });
      await pds.addAccount(repo, { handle, auth: 'dpop' });
      plc.register(did, { signingKey: keys.alice, pds: pds.origin, handle });
      doh.setTxt(`_atproto.${handle}`, [`did=${did}`]);
      as.addAccount(did, { handle });
      return { did, handle, repo };
    },
    start(body: unknown, headers: Record<string, string> | Array<[string, string]> = { origin: TEST_PUBLIC_ORIGIN }) {
      const h = new Headers(headers);
      h.set('content-type', 'application/json');
      return running.fetch('/api/v1/auth/start', { method: 'POST', headers: h, body: JSON.stringify(body) });
    },
    /** POST auth/start for `handle`: the authorize URL and the login-binding cookie value. */
    async begin(handle: string): Promise<{ authorizeUrl: string; binding: string }> {
      const r = await read(await w.start({ handle }));
      if (r.status !== 200) throw new Error(`auth/start answered ${r.status}: ${JSON.stringify(r.body)}`);
      const binding = cookieValue(r.cookies, BINDING_COOKIE);
      if (binding === null) throw new Error('auth/start set no login-binding cookie');
      return { authorizeUrl: (r.body as { authorizeUrl: string }).authorizeUrl, binding };
    },
    /** The browser at the fake AS: the callback path and query it is redirected to. */
    async browse(authorizeUrl: string): Promise<string> {
      const res = await router(new Request(authorizeUrl));
      const location = res.headers.get('location');
      if (res.status !== 303 || location === null) throw new Error(`authorize answered ${res.status}`);
      const back = new URL(location);
      if (`${back.origin}${back.pathname}` !== `${TEST_PUBLIC_ORIGIN}/oauth/callback`) {
        throw new Error(`redirected to ${back.origin}${back.pathname}`);
      }
      return `${back.pathname}${back.search}`;
    },
    callback(path: string, binding: string | null) {
      return running.fetch(path, binding === null ? {} : { headers: { cookie: `${BINDING_COOKIE}=${binding}` } });
    },
    /** The callback as requested with exactly `headers` and the binding cookie. */
    callbackWith(headers: Record<string, string>, path: string, binding: string | null) {
      return rawGet(running, path, binding === null ? headers : { ...headers, cookie: `${BINDING_COOKIE}=${binding}` });
    },
    /** A full sign-in through the routes; returns the session cookie value. */
    async signIn(user: User): Promise<string> {
      const { authorizeUrl, binding } = await w.begin(user.handle);
      const r = await read(await w.callback(await w.browse(authorizeUrl), binding));
      if (r.status !== 303) throw new Error(`callback answered ${r.status}: ${JSON.stringify(r.body)}`);
      const token = cookieValue(r.cookies, SESSION_COOKIE);
      if (token === null) throw new Error('the callback set no session cookie');
      return token;
    },
    sessionGet(token: string | null) {
      return running.fetch(
        '/api/v1/auth/session',
        token === null ? {} : { headers: { cookie: `${SESSION_COOKIE}=${token}` } },
      );
    },
    async csrf(token: string): Promise<string> {
      const r = await read(await w.sessionGet(token));
      return (r.body as { csrfToken: string }).csrfToken;
    },
    count(table: string, where = '1 = 1', ...params: string[]): number {
      return running.db.one<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, ...params)?.n ?? -1;
    },
    accountStatus(did: string): string | null {
      return running.db.one<{ s: string }>('SELECT oauth_status AS s FROM accounts WHERE did = ?', did)?.s ?? null;
    },
    tokenSuccesses(): number {
      return as.calls.entries.filter((c) => c.path === '/oauth/token' && c.status === 200).length;
    },
  };
  return w;
}

type World = Awaited<ReturnType<typeof world>>;

/** Rows that hold a sign-in: OAuth sessions, web sessions, accounts. */
/** PAR requests the fake AS accepted (a DPoP nonce retry sends a second, refused one). */
function parsAccepted(w: World): number {
  return w.as.calls.entries.filter((c) => c.path === '/oauth/par' && c.status >= 200 && c.status < 300).length;
}

function signInRows(w: World): { oauth: number; web: number; accounts: number } {
  return { oauth: w.count('oauth_sessions'), web: w.count('web_sessions'), accounts: w.count('accounts') };
}

function normaliseSqlValue(value: unknown): unknown {
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString('hex');
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex');
  return value;
}

function databaseSnapshot(w: World): Record<string, unknown[]> {
  const tables = w.db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  return Object.fromEntries(
    tables.map(({ name }) => {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      const rows = w.db
        .all<Record<string, unknown>>(`SELECT * FROM ${quoted}`)
        .map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, normaliseSqlValue(value)])));
      rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      return [name, rows];
    }),
  );
}

function heldBody(value: string): { body: ReadableStream<Uint8Array>; reached: Promise<void>; release(): void } {
  let reached!: () => void;
  const started = new Promise<void>((resolve) => (reached = resolve));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let pulled = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (pulled) return;
      pulled = true;
      reached();
      await held;
      controller.enqueue(new TextEncoder().encode(value));
      controller.close();
    },
  });
  return { body, reached: started, release };
}

/** Alice signed in, with an open namespace and two records to remove: a single one and a batch of two listens. */
async function outboxWorld() {
  const w = await world({
    outbox: true,
    env: {
      LEXICON_PREFIX: OUTBOX_TEST_PREFIX,
      NAMESPACE_OWNERSHIP_REF: 'test-only: fake authority proof',
      NAMESPACE_PUBLICATION_REF: OUTBOX_TEST_PUBLICATION_REF,
      NAMESPACE_BATCH_PUBLICATION_REF: `sha256:${'e'.repeat(64)}`,
    },
  });
  const alice = await w.addUser(ALICE, 'alice');
  let cookie = await w.signIn(alice);
  return Object.assign(w, {
    alice,
    async signInAgain() {
      cookie = await w.signIn(alice);
    },
    async disconnect() {
      const response = await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: {
          cookie: `${SESSION_COOKIE}=${cookie}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(cookie),
        },
      });
      expect(response.status).toBe(204);
      await w.app.composed.app.auth.oauth.drainPendingRevocations();
    },
    /** The next answer to `nsid` arrives only after `release`; `answer` replaces what the PDS says. */
    holdAnswer(nsid: string, answer: (req: Request) => Promise<Response> = w.state.forward) {
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      w.state.intercept = (req) => {
        if (new URL(req.url).pathname !== `/xrpc/${nsid}`) return null;
        return answer(req).then(async (response) => {
          // The first answer may only name the nonce to use.
          if (response.headers.get('www-authenticate')?.includes('use_dpop_nonce')) return response;
          w.state.intercept = null;
          reached.resolve();
          await release.promise;
          return response;
        });
      };
      return { reached: reached.promise, release: release.resolve };
    },
    /** As `answer` for `holdAnswer`: the PDS carries nothing out and says `make()` instead. */
    instead: (make: () => Response) => async (req: Request) => {
      const response = await w.state.forward(new Request(req.url, { headers: req.headers }));
      return response.headers.get('www-authenticate')?.includes('use_dpop_nonce') ? response : make();
    },
    /** Answers of the PDS to `nsid`, without the ones that only name a nonce. */
    answers: (nsid: string) =>
      w.calls.entries.filter((entry) => entry.path === `/xrpc/${nsid}` && entry.status !== 401).length,
    operation(id: string) {
      const row = w.db.one<{
        state: string;
        attempts: number;
        last_error: string | null;
        due_at: number;
        removal_send_state: string | null;
        removal_reached: string | null;
      }>(
        'SELECT state, attempts, last_error, due_at, removal_send_state, removal_reached FROM operations WHERE id = ?',
        id,
      );
      if (row === null) throw new Error(`no operation ${id}`);
      return row;
    },
    async scrobble(track: string) {
      const created = await enqueueScrobbleCreates(w.app.composed.core.deps, {
        did: ALICE,
        origin: 'web',
        inputs: [{ artist: 'A', track, listenedAt: '2026-01-15T11:00:00Z' }],
      });
      if (!created.ok) throw new Error('enqueue failed');
      return created.operations[0]!;
    },
  });
}

const HELD_RKEY = '3lb2heldansw2';
const HELD_LISTEN = { artist: 'A', track: 'T', listenedAt: '2026-01-14T10:00:00Z', createdAt: '2026-01-15T12:00:00Z' };
/** What a removal meets on the PDS: a whole record, or a batch that keeps one of its two listens. */
const REMOVALS = [
  {
    kind: 'record',
    collection: `${OUTBOX_TEST_PREFIX}.scrobble`,
    record: { $type: `${OUTBOX_TEST_PREFIX}.scrobble`, ...HELD_LISTEN },
    write: 'com.atproto.repo.deleteRecord',
  },
  {
    kind: 'listen of a batch',
    collection: `${OUTBOX_TEST_PREFIX}.scrobbleBatch`,
    record: {
      $type: `${OUTBOX_TEST_PREFIX}.scrobbleBatch`,
      createdAt: '2026-01-15T12:00:00Z',
      listens: [
        { id: '3lb2batchidab', ...HELD_LISTEN },
        { id: '3lb2batchidac', ...HELD_LISTEN, listenedAt: '2026-01-14T11:00:00Z' },
      ],
    },
    write: 'com.atproto.repo.putRecord',
  },
] as const;

/** The record is on the PDS and in the index, and its owner asked to remove it. */
async function admitRemoval(w: Awaited<ReturnType<typeof outboxWorld>>, c: (typeof REMOVALS)[number]) {
  const deps = w.app.composed.core.deps;
  await w.alice.repo.put(c.collection, HELD_RKEY, c.record);
  const uri = `at://${ALICE}/${c.collection}/${HELD_RKEY}`;
  if (c.kind === 'record') return enqueueScrobbleDelete(deps, { did: ALICE, uri, origin: 'web' }).id;
  const proof = await proofAt(w.alice.repo, c.collection, HELD_RKEY);
  const at = { receiptNs: BigInt(T0) * 1_000_000n, nowNs: BigInt(T0) * 1_000_000n, prefix: OUTBOX_TEST_PREFIX };
  expect(w.db.tx(() => applyRecordProof(w.db, proof, at)).outcome).toBe('applied');
  return enqueueBatchListenDelete(deps, { did: ALICE, uri, listenIds: ['3lb2batchidab'], origin: 'web' }).id;
}

// ---------------------------------------------------------------------------

/** One of each write that can be under way when the owner disconnects. */
const WRITES = [
  {
    work: 'a new listen',
    write: 'com.atproto.repo.createRecord',
    removal: false,
    admit: async (w: Awaited<ReturnType<typeof outboxWorld>>) => (await w.scrobble('Held')).id,
  },
  {
    work: 'the indexing setting',
    write: 'com.atproto.repo.putRecord',
    removal: false,
    admit: async (w: Awaited<ReturnType<typeof outboxWorld>>) => {
      const set = await enqueueSettings(w.app.composed.core.deps, { did: ALICE, indexing: 'enabled', origin: 'web' });
      if (!set.ok) throw new Error('enqueue failed');
      return set.operation.id;
    },
  },
  ...REMOVALS.map((c) => ({
    work: `the removal of a ${c.kind}`,
    write: c.write,
    removal: true,
    admit: (w: Awaited<ReturnType<typeof outboxWorld>>) => admitRemoval(w, c),
  })),
];
/** Whether the owner has signed in again by the time the late answer arrives. */
const both = <T extends object>(cases: readonly T[]) =>
  cases.flatMap((c) => [true, false].map((first) => ({ ...c, first, when: first ? 'after' : 'before' })));

// ---------------------------------------------------------------------------
describe('the auth routes', () => {
  it('restores the stored OAuth writer and sends a packed linked pull batch through the real outbox to the signed fake PDS', async () => {
    const w = await world({
      outbox: true,
      env: {
        LEXICON_PREFIX: OUTBOX_TEST_PREFIX,
        NAMESPACE_OWNERSHIP_REF: 'test-only: fake authority proof',
        NAMESPACE_PUBLICATION_REF: OUTBOX_TEST_PUBLICATION_REF,
        NAMESPACE_BATCH_PUBLICATION_REF: `sha256:${'e'.repeat(64)}`,
      },
    });
    const alice = await w.addUser(ALICE, 'alice');
    await w.signIn(alice);
    const m = w.app.composed.core.deps;
    const linkId = 'oauth-linked-listenbrainz';
    w.db.run(
      `INSERT INTO linked_accounts(id,did,service,remote_user,credential_ciphertext,key_id,forward_scrobbles,forward_now_playing,status,created_at_ms,updated_at_ms)
       VALUES(?,?,'listenbrainz','remote-user',?, 'e1',1,1,'active',?,?)`,
      linkId,
      ALICE,
      new Uint8Array([9]).buffer,
      T0,
      T0,
    );
    w.db.run(
      `INSERT INTO linked_pull_state(link_id,generation,source_service,source_account,listen_watermark_ms,updated_at_ms)
       VALUES(?,1,'listenbrainz','remote-user',0,?)`,
      linkId,
      T0,
    );
    stagePullPage(w.db, {
      linkId,
      generation: 1,
      sourceService: 'listenbrainz',
      sourceAccount: 'remote-user',
      did: ALICE,
      proposedCursor: 'upstream-page-2',
      proposedWatermarkMs: T0,
      nowMs: T0,
      items: Array.from({ length: 3 }, (_, i) => ({
        itemKey: `remote-${i}`,
        listenedAtMs: T0 - (3 - i) * 1000,
        payload: {
          artist: 'Pulled Artist',
          track: `Pulled Track ${i}`,
          listenedAt: new Date(T0 - (3 - i) * 1000).toISOString(),
        },
      })),
    });
    const oauth = w.app.composed.app.auth.oauth;
    const availability = () =>
      pullWriterAvailability({
        did: ALICE,
        publicationEnabled: w.app.config.app.publication,
        batchPublicationEnabled: w.app.config.app.batchPublication,
        prefix: w.app.config.app.prefix,
        signInAllowed: true,
        sessionStore: oauth.sessionStore,
        restore: (did) => oauth.restore(did),
      });
    expect(await availability()).toEqual({ available: true });
    const accepted = await writePullSlice(m, { linkId, generation: 1, available: availability });
    expect(accepted.accepted).toBe(3);
    expect(
      w.db.one(
        "SELECT count(*) AS n FROM operations WHERE did=? AND collection=? AND origin='import'",
        ALICE,
        `${OUTBOX_TEST_PREFIX}.scrobbleBatch`,
      ),
    ).toEqual({ n: 1 });
    expect(w.app.timers.pending().length).toBeGreaterThan(0);
    await w.app.composed.core.extensionAlarm();
    const records = await alice.repo.list(`${OUTBOX_TEST_PREFIX}.scrobbleBatch`);
    expect(records).toHaveLength(1);
    expect((records[0]!.value as { listens: Array<{ track: string }> }).listens.map((item) => item.track)).toEqual([
      'Pulled Track 0',
      'Pulled Track 1',
      'Pulled Track 2',
    ]);
    expect(
      w.db.one(
        "SELECT count(*) AS n FROM operations WHERE did=? AND collection=? AND state='succeeded'",
        ALICE,
        `${OUTBOX_TEST_PREFIX}.scrobbleBatch`,
      ),
    ).toEqual({ n: 1 });
    expect(w.db.one('SELECT count(*) AS n FROM linked_pull_items WHERE link_id=?', linkId)).toEqual({ n: 0 });
    expect((await writePullSlice(m, { linkId, generation: 1, available: availability })).accepted).toBe(0);
  });

  it('POST /api/v1/auth/start {handle} returns an authorizeUrl at the fake AS; a malformed handle is 422 fields.handle; the 11th request in a minute from one IP is 429', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');

    const ok = await read(await w.start({ handle: alice.handle }));
    expect(ok.status).toBe(200);
    expect(contract('POST', '/api/v1/auth/start', ok)).toBe('valid');
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(Object.keys(ok.body as Record<string, unknown>)).toEqual(['authorizeUrl']);
    expect(ok.headers.get('location')).toBeNull();
    expect(ok.cookies).toHaveLength(1);
    expect(ok.cookies[0]).toMatch(BINDING_SET);
    // The secrets this sign-in stored appear nowhere in the answer: body, URL, headers or cookies.
    const stored = w.db.one<{ key_hash: ArrayBuffer; ciphertext: ArrayBuffer }>(
      'SELECT key_hash, ciphertext FROM oauth_states',
    )!;
    const state = JSON.parse(
      createBox(w.secrets.encryptionKeys, seededRandom(1)).openText(
        'oauth-state',
        new Uint8Array(stored.ciphertext),
        oauthStateAad(Buffer.from(stored.key_hash).toString('hex')),
      ),
    ) as { verifier: string; dpopJwk: { d: string } };
    const answer = decodeURIComponent(JSON.stringify([ok.body, [...ok.headers], ok.cookies]));
    for (const secret of [state.verifier, state.dpopJwk.d]) {
      expect(secret.length).toBeGreaterThanOrEqual(43);
      expect(answer).not.toContain(secret);
    }
    const url = new URL((ok.body as { authorizeUrl: string }).authorizeUrl);
    expect(`${url.origin}${url.pathname}`).toBe('https://as.test/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe(`${TEST_PUBLIC_ORIGIN}/oauth/client-metadata.json`);
    expect(url.searchParams.get('request_uri')).toMatch(/^urn:ietf:params:oauth:request_uri:/);
    expect(parsAccepted(w)).toBe(1);
    expect(w.count('oauth_states')).toBe(1);

    for (const handle of ['not a handle', 'alice', 'alice.example', '']) {
      const bad = await read(await w.start({ handle }));
      expect(bad.status).toBe(422);
      expect(contract('POST', '/api/v1/auth/start', bad)).toBe('valid');
      expect(bad.body).toMatchObject({
        error: { code: 'validation_failed', fields: { handle: 'Expected a handle.' } },
      });
      expect(bad.cookies).toEqual([]);
    }
    const extra = await read(await w.start({ handle: alice.handle, returnTo: '/x' }));
    expect(extra.status).toBe(422);
    expect(extra.body).toMatchObject({ error: { fields: { handle: 'Expected a handle.' } } });
    // Malformed input never reached the AS and stored no state.
    expect(parsAccepted(w)).toBe(1);
    expect(w.count('oauth_states')).toBe(1);

    // Requests 7-10 are admitted; the 11th in the same minute from the same IP is refused.
    for (let i = 7; i <= 10; i++) expect((await w.start({ handle: alice.handle })).status).toBe(200);
    expect(w.count('oauth_states')).toBe(5);
    const limited = await read(await w.start({ handle: alice.handle }));
    expect(limited.status).toBe(429);
    expect(contract('POST', '/api/v1/auth/start', limited)).toBe('valid');
    expect(limited.body).toMatchObject({ error: { code: 'rate_limited' } });
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(limited.cookies).toEqual([]);
    expect(w.count('oauth_states')).toBe(5);
    expect(parsAccepted(w)).toBe(5);

    // The bucket refills: six seconds later one request is admitted again.
    w.advance(6_000);
    expect((await w.start({ handle: alice.handle })).status).toBe(200);
  });

  it('par_failure: a refused or stalled PAR answers 502 with no authorizeUrl, redirect, cookie or stored state', async () => {
    const refused = await world();
    const refusedAlice = await refused.addUser(ALICE, 'alice');
    refused.as.failOAuth('/oauth/par', 'invalid_request', 'fixture PAR refusal', 400);
    const refusedResponse = await read(await refused.start({ handle: refusedAlice.handle }));
    expect(refusedResponse.status).toBe(502);
    expect(contract('POST', '/api/v1/auth/start', refusedResponse)).toBe('valid');
    expect(refusedResponse.body).toMatchObject({ error: { code: 'oauth_upstream' } });
    expect(refusedResponse.headers.get('location')).toBeNull();
    expect(refusedResponse.body).not.toHaveProperty('authorizeUrl');
    expect(refusedResponse.cookies).toEqual([]);
    expect(refused.count('oauth_states')).toBe(0);
    expect(refused.count('oauth_sessions')).toBe(0);
    expect(refused.count('web_sessions')).toBe(0);

    const deadlines: Array<{ ms: number; controller: AbortController }> = [];
    const timedOut = await world({
      timer: {
        timeout(ms) {
          const controller = new AbortController();
          deadlines.push({ ms, controller });
          return controller.signal;
        },
      },
    });
    const timedOutAlice = await timedOut.addUser(ALICE, 'alice');
    let releasePar!: () => void;
    let reachedPar!: () => void;
    const parReached = new Promise<void>((resolve) => {
      reachedPar = resolve;
    });
    timedOut.state.intercept = (req) =>
      new URL(req.url).pathname === '/oauth/par'
        ? new Promise<Response>((resolve) => {
            releasePar = () => resolve(new Response('', { status: 201 }));
            reachedPar();
          })
        : null;
    const pending = timedOut.start({ handle: timedOutAlice.handle }).then(read);
    await parReached;
    const deadline = deadlines.findLast((entry) => !entry.controller.signal.aborted);
    expect(deadline?.ms).toBeGreaterThan(0);
    timedOut.advance(deadline!.ms);
    deadline!.controller.abort();
    const timedOutResponse = await pending;
    expect(timedOutResponse.status).toBe(502);
    expect(contract('POST', '/api/v1/auth/start', timedOutResponse)).toBe('valid');
    expect(timedOutResponse.body).toMatchObject({ error: { code: 'oauth_upstream' } });
    expect(timedOutResponse.headers.get('location')).toBeNull();
    expect(timedOutResponse.body).not.toHaveProperty('authorizeUrl');
    expect(timedOutResponse.cookies).toEqual([]);
    expect(timedOut.count('oauth_states')).toBe(0);
    expect(timedOut.count('oauth_sessions')).toBe(0);
    expect(timedOut.count('web_sessions')).toBe(0);
    releasePar();
  });

  it('auth/start refuses a handle the DID document does not claim with 422 before PAR, and answers 502 when the DID document is unreachable', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const bob = await w.addUser(BOB, 'bob');
    w.plc.setHandle(ALICE, bob.handle);

    const expectRefused = async () => {
      const refused = await read(await w.start({ handle: alice.handle }));
      expect(refused.status).toBe(422);
      expect(contract('POST', '/api/v1/auth/start', refused)).toBe('valid');
      expect(refused.body).toMatchObject({
        error: { code: 'validation_failed', fields: { handle: expect.any(String) } },
      });
      expect(refused.cookies).toEqual([]);
      expect(w.count('oauth_states')).toBe(0);
      expect(parsAccepted(w)).toBe(0);
      expect(signInRows(w)).toEqual({ oauth: 0, web: 0, accounts: 0 });
    };
    await expectRefused();

    w.plc.setHandle(ALICE, null);
    await expectRefused();

    w.plc.setHandle(ALICE, alice.handle);
    w.state.intercept = (req) =>
      new URL(req.url).hostname === 'plc.directory' ? Promise.resolve(new Response('down', { status: 503 })) : null;
    const transient = await read(await w.start({ handle: alice.handle }));
    expect(transient.status).toBe(502);
    expect(transient.body).toMatchObject({ error: { code: 'oauth_upstream' } });
    expect(w.count('oauth_states')).toBe(0);
    expect(parsAccepted(w)).toBe(0);
    expect(signInRows(w)).toEqual({ oauth: 0, web: 0, accounts: 0 });

    // The handle is looked up once: a lookup service that fails right after its answer refuses nobody and caches nothing.
    let lookups = 0;
    w.state.intercept = (req) => {
      const { hostname, pathname } = new URL(req.url);
      if (hostname !== 'cloudflare-dns.com' && pathname !== '/.well-known/atproto-did') return null;
      lookups += 1;
      return lookups === 1 ? null : Promise.resolve(new Response('down', { status: 503 }));
    };
    const verified = await read(await w.start({ handle: alice.handle }));
    w.state.intercept = null;
    expect(verified.status).toBe(200);
    expect(lookups).toBe(1);
    expect(w.db.one<{ handle: string | null }>('SELECT handle FROM identity_cache WHERE did = ?', ALICE)?.handle).toBe(
      alice.handle,
    );
    expect(w.count('oauth_states')).toBe(1);
    expect(parsAccepted(w)).toBe(1);
  });

  it('GET /oauth/callback sets the session cookie, creates the account and 303s to /; error=access_denied 303s to /signin?error=denied with no cookie', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');

    const { authorizeUrl, binding } = await w.begin(alice.handle);
    const res = await read(await w.callback(await w.browse(authorizeUrl), binding));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.cookies).toHaveLength(2);
    expect(res.cookies).toContain(CLEAR_BINDING);
    const sessionSet = res.cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? '';
    expect(sessionSet).toMatch(SESSION_SET);
    const token = cookieValue(res.cookies, SESSION_COOKIE) as string;

    // The account, the web session (hash only) and the sealed OAuth session exist.
    expect(w.db.all('SELECT did, username, oauth_status FROM accounts')).toEqual([
      { did: ALICE, username: 'alice.test', oauth_status: 'active' },
    ]);
    const web = w.db.all<{ did: string; h: string }>('SELECT did, hex(token_hash) AS h FROM web_sessions');
    expect(web).toEqual([{ did: ALICE, h: hashTokenHex(token).toUpperCase() }]);
    expect(w.db.all('SELECT did, client_kid FROM oauth_sessions')).toEqual([{ did: ALICE, client_kid: 'k1' }]);
    expect(w.count('oauth_states')).toBe(0);
    expect(w.as.sessions(ALICE).filter((s) => s.revoked === null)).toHaveLength(1);

    // The AS reports access_denied: 303 to the sign-in page, the binding cleared, nothing stored.
    const before = signInRows(w);
    w.as.nextAuthorize({ error: 'access_denied' });
    const second = await w.begin(alice.handle);
    const back = await w.browse(second.authorizeUrl);
    expect(new URLSearchParams(back.split('?')[1]).get('error')).toBe('access_denied');
    const denied = await read(await w.callback(back, second.binding));
    expect(denied.status).toBe(303);
    expect(denied.headers.get('location')).toBe('/signin?error=denied');
    expect(denied.cookies).toEqual([CLEAR_BINDING]);
    expect(signInRows(w)).toEqual(before);
    expect(w.count('oauth_states')).toBe(0);
    expect(w.tokenSuccesses()).toBe(1);
  });

  it('GET /api/v1/auth/session returns did, handle, username, csrfToken and status, or 401 without a cookie', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');

    const anonymous = await read(await w.sessionGet(null));
    expect(anonymous.status).toBe(401);
    expect(contract('GET', '/api/v1/auth/session', anonymous)).toBe('valid');
    expect(anonymous.body).toMatchObject({ error: { code: 'unauthenticated', message: 'No valid session cookie.' } });
    const unknown = await read(await w.sessionGet('ab'.repeat(32)));
    expect(unknown.status).toBe(401);

    const token = await w.signIn(alice);
    const r = await read(await w.sessionGet(token));
    expect(r.status).toBe(200);
    expect(contract('GET', '/api/v1/auth/session', r)).toBe('valid');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.cookies).toEqual([]); // not due for renewal yet
    const csrfKey = createBox(w.secrets.encryptionKeys, seededRandom(1)).csrfKey();
    const expected = createHmac('sha256', csrfKey).update('atmusic.csrf.v1\0').update(token).digest('hex');
    expect(r.body).toEqual({
      did: ALICE,
      handle: 'alice.test',
      username: 'alice.test',
      csrfToken: expected,
      status: 'active',
      expiresAt: '2026-02-14T12:00:00.000000000Z',
    });

    // A DID whose OAuth session needs a new sign-in reports reauth_required.
    w.db.run("UPDATE accounts SET oauth_status = 'reauth_required' WHERE did = ?", ALICE);
    const reauth = await read(await w.sessionGet(token));
    expect(reauth.status).toBe(200);
    expect(contract('GET', '/api/v1/auth/session', reauth)).toBe('valid');
    expect((reauth.body as { status: string }).status).toBe('reauth_required');
  });

  it('a renamed account that signs in again has its new handle in the session at once, without a resolver read per session request', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    await w.signIn(alice);
    const stored = () => w.db.one<{ handle: string | null }>('SELECT handle FROM users WHERE did = ?', ALICE)?.handle;
    const sessionHandle = async (token: string) => {
      const r = await read(await w.sessionGet(token));
      expect(contract('GET', '/api/v1/auth/session', r)).toBe('valid');
      return (r.body as { handle: string | null }).handle;
    };
    const rename = (handle: string): User => {
      w.plc.register(ALICE, { signingKey: w.key, pds: w.pds.origin, handle });
      w.doh.setTxt(`_atproto.${handle}`, [`did=${ALICE}`]);
      w.as.addAccount(ALICE, { handle });
      return { ...alice, handle };
    };

    // What the daily identity sweep left behind before the rename.
    w.db.run("UPDATE users SET handle = 'alice.test' WHERE did = ?", ALICE);
    const renamed = await w.signIn(rename('renamed.test'));
    w.advance(10 * 60_000); // the identity cache has expired
    const before = w.calls.entries.length;
    expect(await sessionHandle(renamed)).toBe('renamed.test');
    expect(w.calls.entries.length).toBe(before);
    expect(stored()).toBe('renamed.test');

    // The handle lookup of the callback fails: the former handle is not shown either.
    const third = rename('third.test');
    const { authorizeUrl, binding } = await w.begin(third.handle);
    const back = await w.browse(authorizeUrl);
    w.state.intercept = (req) =>
      new URL(req.url).hostname === 'cloudflare-dns.com' && req.method === 'GET'
        ? Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))
        : null;
    const answer = await read(await w.callback(back, binding));
    expect(answer.status).toBe(303);
    expect(await sessionHandle(cookieValue(answer.cookies, SESSION_COOKIE) as string)).toBeNull();
    w.state.intercept = null;
    expect(stored()).toBeNull();
  });

  it('a handle that moved to another account leaves the session and profile of its former holder when the new one signs in', async () => {
    const w = await world({ signIn: { signinPolicy: 'allowlist', signinDids: [ALICE, BOB] } });
    const alice = await w.addUser(ALICE, 'alice');
    const bob = await w.addUser(BOB, 'bob');
    const aliceToken = await w.signIn(alice);
    const bobToken = await w.signIn(bob);
    w.db.run('UPDATE users SET active = 1');
    const shown = async (did: string, token: string) => {
      const session = await read(await w.sessionGet(token));
      const profile = await read(await w.app.fetch(`/api/v1/users/${did}/profile`));
      expect([session.status, profile.status]).toEqual([200, 200]);
      return [(session.body as { handle: unknown }).handle, (profile.body as { handle: unknown }).handle];
    };
    expect(await shown(ALICE, aliceToken)).toEqual(['alice.test', 'alice.test']);
    expect(await shown(BOB, bobToken)).toEqual(['bob.test', 'bob.test']);

    // The handle moves while the identity cached for its former holder is still fresh.
    w.plc.setHandle(BOB, alice.handle);
    w.doh.setTxt(`_atproto.${alice.handle}`, [`did=${BOB}`]);
    w.as.addAccount(BOB, { handle: alice.handle });
    const moved = await w.signIn({ ...bob, handle: alice.handle });
    expect(await shown(BOB, moved)).toEqual(['alice.test', 'alice.test']);
    expect(await shown(ALICE, aliceToken)).toEqual([null, null]);
  });

  it('GET /api/v1/auth/session renews after 24 hours and enforces a separate untouched cookie at its renewed expiry', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const renewing = await w.signIn(alice);

    w.advance(24 * 60 * 60 * 1000 + 1);
    const renewed = await read(await w.sessionGet(renewing));
    expect(renewed.status).toBe(200);
    const renewedCookie = renewed.cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    expect(renewedCookie).toMatch(SESSION_SET);
    expect(cookieValue([renewedCookie as string], SESSION_COOKIE)).toBe(renewing);
    const renewedExpiry = Date.parse((renewed.body as { expiresAt: string }).expiresAt);
    expect(renewedExpiry).toBe(T0 + 24 * 60 * 60 * 1000 + 1 + 30 * 24 * 60 * 60 * 1000);

    // A second session expires with the first; asking for it one millisecond early leaves the first untouched.
    const control = await w.signIn(alice);
    w.advance(renewedExpiry - 1 - w.clock.nowMs());
    expect((await w.sessionGet(control)).status).toBe(200);
    w.advance(1);
    const expired = await read(await w.sessionGet(renewing));
    expect(expired.status).toBe(401);
    expect(expired.cookies).toEqual([]);
  });

  it('POST /api/v1/auth/logout requires CSRF, clears the cookie, deletes the session and revokes upstream when no protocol credential remains', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const deps = { db: w.db, clock: w.clock, random: seededRandom(7), revocations: w.revocations };

    // 1. With an app password, logout keeps the OAuth session (the scrobbler still needs it).
    const first = await w.signIn(alice);
    const password = createAppPassword(deps, { did: ALICE, label: 'phone' });
    const cookie = `${SESSION_COOKIE}=${first}`;
    const csrf = await w.csrf(first);
    const noCsrf = await read(
      await w.app.fetch('/api/v1/auth/logout', { method: 'POST', headers: { cookie, origin: TEST_PUBLIC_ORIGIN } }),
    );
    expect(noCsrf.status).toBe(403);
    expect(contract('POST', '/api/v1/auth/logout', noCsrf)).toBe('valid');
    expect(noCsrf.body).toMatchObject({ error: { code: 'csrf_failed' } });
    const foreign = await read(
      await w.app.fetch('/api/v1/auth/logout', {
        method: 'POST',
        headers: { cookie, origin: 'https://evil.example', 'x-csrf-token': csrf },
      }),
    );
    expect(foreign.status).toBe(403);
    expect(w.count('web_sessions')).toBe(1);
    expect(w.revocations.entries()).toEqual([]);

    const kept = await read(
      await w.app.fetch('/api/v1/auth/logout', {
        method: 'POST',
        headers: { cookie, origin: TEST_PUBLIC_ORIGIN, 'x-csrf-token': csrf },
      }),
    );
    expect(kept.status).toBe(204);
    expect(kept.body).toBe('');
    expect(kept.cookies).toEqual([CLEAR_SESSION]);
    expect(w.count('web_sessions')).toBe(0);
    expect(w.revocations.entries().map((e) => e.kind)).toEqual(['web_session']);
    expect(w.revocations.entries()[0]).toMatchObject({ kind: 'web_session', hash: hashTokenHex(first), did: ALICE });
    expect(w.as.revocations).toEqual([]);
    expect(w.count('oauth_sessions')).toBe(1);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect((await w.sessionGet(first)).status).toBe(401);

    // 2. Without a protocol credential, logout also revokes the OAuth session upstream.
    expect(revokeAppPassword(deps, ALICE, password.id)).toBe(true);
    const second = await w.signIn(alice);
    const revokedBefore = w.as.revocations.length; // the re-sign-in replaced the previous AS session
    const current = w.as.sessions(ALICE).find((s) => s.revoked === null);
    const out = await read(
      await w.app.fetch('/api/v1/auth/logout', {
        method: 'POST',
        headers: {
          cookie: `${SESSION_COOKIE}=${second}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(second),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ everywhere: true }),
      }),
    );
    expect(out.status).toBe(204);
    expect(out.cookies).toEqual([CLEAR_SESSION]);
    expect(w.count('web_sessions')).toBe(0);
    expect(w.count('oauth_sessions')).toBe(0);
    expect(w.accountStatus(ALICE)).toBe('signed_out');
    const upstream = w.as.revocations.slice(revokedBefore);
    expect(upstream).toHaveLength(1);
    expect(upstream[0]).toMatchObject({ source: 'endpoint', sub: ALICE, sessionId: current?.id, known: true });
    expect(w.as.sessions(ALICE).every((s) => s.revoked !== null)).toBe(true);
    expect(
      w.revocations
        .entries()
        .slice(-2)
        .map((e) => e.kind),
    ).toEqual(['web_session', 'oauth_session']);
  });

  it('revocation HTTP 500 still invalidates local sessions, clears cookies and logs no upstream secrets', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const token = await w.signIn(alice);
    const csrf = await w.csrf(token);
    const current = w.as.sessions(ALICE).find((s) => s.revoked === null);
    expect(current).toBeDefined();
    const requests: string[] = [];
    const upstreamSecret = 'upstream-revocation-response-secret';
    w.state.intercept = (req) => {
      if (new URL(req.url).pathname !== '/oauth/revoke') return null;
      requests.push(req.url);
      // Never echo an upstream error body, request token or DPoP material.
      return Promise.resolve(new Response(upstreamSecret, { status: 500 }));
    };
    const out = await read(
      await w.app.fetch('/api/v1/auth/logout', {
        method: 'POST',
        headers: {
          cookie: `${SESSION_COOKIE}=${token}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': csrf,
        },
      }),
    );
    expect(requests).toHaveLength(1);
    expect(out.status).toBe(204);
    expect(out.body).toBe('');
    expect(out.cookies).toEqual([CLEAR_SESSION]);
    expect(w.count('web_sessions')).toBe(0);
    expect(w.count('oauth_sessions')).toBe(0);
    expect(w.accountStatus(ALICE)).toBe('signed_out');
    expect((await w.sessionGet(token)).status).toBe(401);
    expect(w.revocations.entries().map((e) => e.kind)).toEqual(['web_session', 'oauth_session']);
    // A failed upstream revoke is not a claim of remote invalidation.
    expect(w.as.sessions(ALICE).find((s) => s.id === current?.id)?.revoked).toBeNull();
    // The maintained client's revoke() swallows endpoint failures. Assert
    // our local sign-out log, not an invented upstream-success/failure log.
    expect(w.app.log.logs.filter((l) => l.event === 'signed_out')).toEqual([
      expect.objectContaining({
        level: 'info',
        did: ALICE,
        sessions: 1,
        localOutcome: 'signed_out',
        upstreamOutcome: 'unconfirmed',
      }),
    ]);
    const exposed = JSON.stringify([out.body, out.cookies, w.app.log.lines]);
    for (const secret of [token, csrf, upstreamSecret, current?.accessToken, current?.refreshToken]) {
      expect(secret).toBeTypeOf('string');
      expect(exposed).not.toContain(secret as string);
    }
  });

  it('unsupported_revocation: signing out where the server has no revocation endpoint answers 204, clears the cookie and sends no revoke', async () => {
    const withoutEndpoint = await world();
    const noEndpointAlice = await withoutEndpoint.addUser(ALICE, 'alice');
    withoutEndpoint.as.setMetadata({ revocation_endpoint: null });
    const oldCookie = await withoutEndpoint.signIn(noEndpointAlice);
    const noEndpointCsrf = await withoutEndpoint.csrf(oldCookie);
    const before = withoutEndpoint.as.calls.entries.length;
    const noEndpointOut = await read(
      await withoutEndpoint.app.fetch('/api/v1/auth/logout', {
        method: 'POST',
        headers: {
          cookie: `${SESSION_COOKIE}=${oldCookie}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': noEndpointCsrf,
        },
      }),
    );
    expect(noEndpointOut.status).toBe(204);
    expect(noEndpointOut.body).toBe('');
    expect(noEndpointOut.cookies).toEqual([CLEAR_SESSION]);
    expect((await withoutEndpoint.sessionGet(oldCookie)).status).toBe(401);
    expect(withoutEndpoint.count('web_sessions')).toBe(0);
    expect(withoutEndpoint.count('oauth_sessions')).toBe(0);
    // No request of any kind that could revoke: the server was sent nothing but reads, whatever the path.
    expect(withoutEndpoint.as.calls.entries.slice(before).filter((call) => call.method !== 'GET')).toEqual([]);
  });

  it('GET /oauth/client-metadata.json and /oauth/jwks.json answer with Cache-Control max-age=300 and no Set-Cookie', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const token = await w.signIn(alice);
    const cookie = `${SESSION_COOKIE}=${token}; ${BINDING_COOKIE}=${'cd'.repeat(32)}`;

    const variants: Array<Record<string, string>> = [{}, { cookie }];
    for (const headers of variants) {
      const meta = await read(await w.app.fetch('/oauth/client-metadata.json', { headers }));
      expect(meta.status).toBe(200);
      expect(contract('GET', '/oauth/client-metadata.json', meta)).toBe('valid');
      expect(meta.headers.get('cache-control')).toBe('public, max-age=300');
      expect(meta.cookies).toEqual([]);
      expect(meta.body).toEqual(
        buildClientMetadata({ publicOrigin: TEST_PUBLIC_ORIGIN, prefix: FIXTURE_PREFIX, transitionGeneric: false }),
      );
      expect((meta.body as { scope: string }).scope).toBe(
        `atproto repo:${FIXTURE_PREFIX}.scrobble repo:${FIXTURE_PREFIX}.follow repo:${FIXTURE_PREFIX}.settings repo:${FIXTURE_PREFIX}.love`,
      );

      const jwks = await read(await w.app.fetch('/oauth/jwks.json', { headers }));
      expect(jwks.status).toBe(200);
      expect(contract('GET', '/oauth/jwks.json', jwks)).toBe('valid');
      expect(jwks.headers.get('cache-control')).toBe('public, max-age=300');
      expect(jwks.cookies).toEqual([]);
      const k1 = testJwk('k1', 'atmusic test signing key one');
      expect(jwks.body).toEqual({
        keys: [{ kty: 'EC', crv: 'P-256', x: k1.x, y: k1.y, kid: 'k1', alg: 'ES256', use: 'sig' }],
      });
      expect(JSON.stringify(jwks.body)).not.toContain(k1.d);
    }
    // HEAD: the same headers, no body, still no cookie.
    const head = await w.app.fetch('/oauth/jwks.json', { method: 'HEAD', headers: { cookie } });
    expect(head.status).toBe(200);
    expect(head.headers.get('cache-control')).toBe('public, max-age=300');
    expect(head.headers.getSetCookie()).toEqual([]);
    expect(await head.text()).toBe('');
    // The fake AS fetched both documents from these routes and verified our assertion with them.
    expect(w.calls.count({ host: APP_HOST, path: '/oauth/client-metadata.json', status: 200 })).toBeGreaterThanOrEqual(
      1,
    );
    expect(w.calls.count({ host: APP_HOST, path: '/oauth/jwks.json', status: 200 })).toBeGreaterThanOrEqual(1);
    expect(w.tokenSuccesses()).toBe(1);
  });

  it('POST /api/v1/auth/start with a foreign or duplicate Origin is 403 csrf_failed and stores no state; a valid start sets __Host-atmusic_oauth with HttpOnly, Secure, SameSite=Lax, Path=/ and Max-Age=600', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const refusals: Array<Record<string, string> | Array<[string, string]>> = [
      { origin: 'https://evil.example' },
      { origin: 'http://music.example.test' },
      { origin: 'https://music.example.test:8443' },
      { origin: 'null' },
      {},
      [
        ['origin', TEST_PUBLIC_ORIGIN],
        ['origin', TEST_PUBLIC_ORIGIN],
      ],
      { origin: `${TEST_PUBLIC_ORIGIN}, ${TEST_PUBLIC_ORIGIN}` },
    ];
    for (const headers of refusals) {
      const r = await read(await w.start({ handle: alice.handle }, headers));
      expect(r.status).toBe(403);
      expect(contract('POST', '/api/v1/auth/start', r)).toBe('valid');
      expect(r.body).toMatchObject({ error: { code: 'csrf_failed', message: 'Origin or X-CSRF-Token check failed.' } });
      expect(r.cookies).toEqual([]);
    }
    expect(w.count('oauth_states')).toBe(0);
    expect(w.as.count('/oauth/par')).toBe(0);
    expect(w.count('identity_cache')).toBe(0);

    const ok = await read(await w.start({ handle: alice.handle }));
    expect(ok.status).toBe(200);
    expect(ok.cookies).toHaveLength(1);
    expect(ok.cookies[0]).toMatch(BINDING_SET);
    // The state is bound to SHA-256 of exactly that cookie value.
    const binding = cookieValue(ok.cookies, BINDING_COOKIE) as string;
    expect(w.db.all('SELECT hex(session_binding) AS b FROM oauth_states')).toEqual([
      { b: hashTokenHex(binding).toUpperCase() },
    ]);
  });

  it('a callback URL replayed from another cookie jar, or sent without __Host-atmusic_oauth, is 403 oauth_binding_mismatch, stores no session and sets no session cookie', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');

    // The attacker's flow, its callback URL delivered to a victim whose jar holds its own binding.
    const attacker = await w.begin(alice.handle);
    const victim = await w.begin(alice.handle);
    const attackerCallback = await w.browse(attacker.authorizeUrl);
    for (const [path, binding] of [
      [attackerCallback, victim.binding],
      [await w.browse(victim.authorizeUrl), null],
    ] as const) {
      const r = await read(await w.callback(path, binding));
      expect(r.status).toBe(403);
      expect(contract('GET', '/oauth/callback', r)).toBe('valid');
      expect(r.body).toMatchObject({
        error: {
          code: 'oauth_binding_mismatch',
          message: 'The sign-in could not be bound to this browser or identity.',
        },
      });
      expect(r.cookies).toEqual([CLEAR_BINDING]);
    }
    // A malformed or repeated binding cookie counts as none.
    const third = await w.begin(alice.handle);
    const thirdPath = await w.browse(third.authorizeUrl);
    const repeated = await read(
      await w.app.fetch(thirdPath, {
        headers: { cookie: `${BINDING_COOKIE}=${third.binding}; ${BINDING_COOKIE}=${third.binding}` },
      }),
    );
    expect(repeated.status).toBe(403);
    expect(repeated.cookies).toEqual([CLEAR_BINDING]);

    // Nothing was exchanged or stored, and each state is consumed: the right cookie cannot finish it now.
    expect(w.tokenSuccesses()).toBe(0);
    expect(signInRows(w)).toEqual({ oauth: 0, web: 0, accounts: 0 });
    expect(w.count('oauth_states')).toBe(0);
    const late = await read(await w.callback(attackerCallback, attacker.binding));
    expect(late.status).toBe(403);
    expect(signInRows(w)).toEqual({ oauth: 0, web: 0, accounts: 0 });
  });

  it('stale state, AS denial, wrong issuer and wrong subject fail at the callback boundary without adding sessions or writes', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');

    // Replayed: the callback URL of a completed sign-in, sent again with the same cookie.
    const done = await w.begin(alice.handle);
    const donePath = await w.browse(done.authorizeUrl);
    expect((await w.callback(donePath, done.binding)).status).toBe(303);
    const afterFirst = { rows: signInRows(w), tokens: w.tokenSuccesses(), as: w.as.sessions(ALICE).length };
    expect(afterFirst.rows).toEqual({ oauth: 1, web: 1, accounts: 1 });
    const operationsBefore = w.count('operations');
    const expectNoWrites = () => {
      expect(signInRows(w)).toEqual(afterFirst.rows);
      expect(w.count('operations')).toBe(operationsBefore);
      for (const method of ['createRecord', 'putRecord', 'deleteRecord', 'applyWrites']) {
        expect(w.pds.count(`com.atproto.repo.${method}`)).toBe(0);
      }
    };

    const expired = await w.begin(alice.handle);
    const expiredPath = await w.browse(expired.authorizeUrl);
    w.advance(600_001);
    const cases: Array<[string, string, string | null]> = [
      ['replayed', donePath, done.binding],
      ['expired', expiredPath, expired.binding],
      [
        'unknown',
        `/oauth/callback?state=${'x'.repeat(22)}&code=c&iss=${encodeURIComponent('https://as.test')}`,
        done.binding,
      ],
    ];
    for (const [, path, binding] of cases) {
      const r = await read(await w.callback(path, binding));
      expect(r.status).toBe(403);
      expect(contract('GET', '/oauth/callback', r)).toBe('valid');
      expect(r.body).toMatchObject({ error: { code: 'oauth_binding_mismatch' } });
      expect(r.cookies).toEqual([CLEAR_BINDING]);
      expectNoWrites();
    }
    // An AS error.
    w.as.nextAuthorize({ error: 'access_denied' });
    const refused = await w.begin(alice.handle);
    const r = await read(await w.callback(await w.browse(refused.authorizeUrl), refused.binding));
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe('/signin?error=denied');
    expect(r.cookies).toEqual([CLEAR_BINDING]);
    expectNoWrites();

    // An authorization response with a different issuer is rejected before code exchange.
    w.as.nextAuthorize({ iss: 'https://evil.test' });
    const wrongIssuer = await w.begin(alice.handle);
    const wrongIssuerPath = await w.browse(wrongIssuer.authorizeUrl);
    const tokensBeforeIssuer = w.tokenSuccesses();
    const issuerResult = await read(await w.callback(wrongIssuerPath, wrongIssuer.binding));
    expect(issuerResult.status).toBe(403);
    expect(contract('GET', '/oauth/callback', issuerResult)).toBe('valid');
    expect(issuerResult.body).toMatchObject({ error: { code: 'oauth_binding_mismatch' } });
    expect(issuerResult.cookies).toEqual([CLEAR_BINDING]);
    expect(w.tokenSuccesses()).toBe(tokensBeforeIssuer);
    expectNoWrites();

    // The AS issues a valid token for Bob during Alice's flow; the actual HTTP callback rejects and revokes it.
    const bob = await w.addUser(BOB, 'bob');
    w.as.nextAuthorize({ sub: bob.did });
    const wrongSubject = await w.begin(alice.handle);
    const wrongSubjectPath = await w.browse(wrongSubject.authorizeUrl);
    const tokensBeforeSubject = w.tokenSuccesses();
    const subjectResult = await read(await w.callback(wrongSubjectPath, wrongSubject.binding));
    expect(subjectResult.status).toBe(403);
    expect(contract('GET', '/oauth/callback', subjectResult)).toBe('valid');
    expect(subjectResult.body).toMatchObject({ error: { code: 'oauth_binding_mismatch' } });
    expect(subjectResult.cookies).toEqual([CLEAR_BINDING]);
    expect(w.tokenSuccesses()).toBe(tokensBeforeSubject + 1);
    expect(w.as.sessions(BOB)).toHaveLength(1);
    expect(w.as.sessions(BOB)[0]?.revoked?.source).toBe('endpoint');
    expectNoWrites();

    // Corrupt the token-endpoint DPoP proof inside the fixture transport. The AS must reject the actual callback exchange.
    const badProof = await w.begin(alice.handle);
    const badProofPath = await w.browse(badProof.authorizeUrl);
    const tokenCallsBeforeBadProof = w.as.calls.entries.length;
    w.state.intercept = (req) => {
      if (new URL(req.url).pathname !== '/oauth/token') return null;
      const headers = new Headers(req.headers);
      headers.set('dpop', 'malformed-dpop-proof');
      return w.as.fetch(new Request(req, { headers }));
    };
    const badProofResult = await read(await w.callback(badProofPath, badProof.binding));
    w.state.intercept = null;
    expect(badProofResult.status).toBe(502);
    expect(contract('GET', '/oauth/callback', badProofResult)).toBe('valid');
    expect(badProofResult.body).toMatchObject({ error: { code: 'oauth_upstream' } });
    expect(badProofResult.cookies).toEqual([CLEAR_BINDING]);
    expect(
      w.as.calls.entries
        .slice(tokenCallsBeforeBadProof)
        .some((entry) => entry.path === '/oauth/token' && entry.status >= 400 && entry.status < 500),
    ).toBe(true);
    expectNoWrites();

    // Nothing beyond Alice's original sign-in was stored.
    expect(w.as.sessions(ALICE)).toHaveLength(afterFirst.as);
    expect(w.count('accounts', 'did = ?', BOB)).toBe(0);
    expect(w.count('oauth_states')).toBe(0);
  });

  it('a refused callback sends a page load to /signin with a short code and every other client the JSON refusal, with the same cookies and stored rows', async () => {
    const policy: { signinPolicy: 'allowlist'; signinDids: string[] } = {
      signinPolicy: 'allowlist',
      signinDids: [ALICE, BOB],
    };
    const w = await world({ signIn: policy });
    const alice = await w.addUser(ALICE, 'alice');
    const bob = await w.addUser(BOB, 'bob');
    const path = async (flow: { authorizeUrl: string }) => w.browse(flow.authorizeUrl);

    type Attempt = { path: string; binding: string | null };
    const refusals: Array<{
      page: string;
      json: [number, string];
      prepare: () => Promise<Attempt>;
      restore?: () => void;
    }> = [
      {
        page: 'expired',
        json: [403, 'oauth_binding_mismatch'],
        prepare: async () => {
          const flow = await w.begin(alice.handle);
          const attempt = { path: await path(flow), binding: flow.binding };
          w.advance(600_001);
          return attempt;
        },
      },
      {
        // Consumed by a first use, here one without the binding cookie.
        page: 'expired',
        json: [403, 'oauth_binding_mismatch'],
        prepare: async () => {
          const flow = await w.begin(alice.handle);
          const attempt = { path: await path(flow), binding: flow.binding };
          expect((await w.callback(attempt.path, null)).status).toBe(403);
          return attempt;
        },
      },
      {
        page: 'expired',
        json: [403, 'oauth_binding_mismatch'],
        prepare: async () => ({ path: await path(await w.begin(alice.handle)), binding: null }),
      },
      {
        page: 'mismatch',
        json: [403, 'oauth_binding_mismatch'],
        prepare: async () => {
          w.as.nextAuthorize({ sub: bob.did });
          const flow = await w.begin(alice.handle);
          return { path: await path(flow), binding: flow.binding };
        },
      },
      {
        page: 'not_allowed',
        json: [403, 'signin_not_allowed'],
        prepare: async () => {
          const flow = await w.begin(bob.handle);
          policy.signinDids = [ALICE];
          return { path: await path(flow), binding: flow.binding };
        },
        restore: () => {
          policy.signinDids = [ALICE, BOB];
        },
      },
      {
        page: 'provider',
        json: [502, 'oauth_upstream'],
        prepare: async () => {
          const flow = await w.begin(alice.handle);
          w.as.failOAuth('/oauth/token', 'server_error', 'fixture outage', 500);
          return { path: await path(flow), binding: flow.binding };
        },
      },
    ];

    for (const { page, json, prepare, restore } of refusals) {
      for (const headers of [PAGE_LOAD, { accept: 'application/json, Text/HTML; level=1; q=0.1' }]) {
        const attempt = await prepare();
        const r = await w.callbackWith(headers, attempt.path, attempt.binding);
        restore?.();
        expect([page, r.status, r.headers.get('location')]).toEqual([page, 303, `/signin?error=${page}`]);
        expect(r.headers.get('cache-control')).toBe('no-store');
        expect(r.cookies).toEqual([CLEAR_BINDING]);
        expect(r.body).toBe('');
      }
      const clients: Array<Record<string, string>> = [
        {},
        { accept: 'application/json' },
        { ...PAGE_LOAD, 'sec-fetch-mode': 'cors' },
        { accept: 'application/json, text/html;q=0' },
        { accept: 'text/html-sandboxed' },
      ];
      for (const headers of clients) {
        const attempt = await prepare();
        const r = await w.callbackWith(headers, attempt.path, attempt.binding);
        restore?.();
        expect([page, r.status, (r.body as { error: { code: string } }).error.code]).toEqual([page, ...json]);
        expect(contract('GET', '/oauth/callback', r)).toBe('valid');
        expect(r.cookies).toEqual([CLEAR_BINDING]);
      }
      // Keep the auth/start bucket full.
      w.advance(60_000);
    }

    // An authorization server error other than a cancelled consent is the provider's.
    w.as.nextAuthorize({ error: 'server_error' });
    const failed = await w.begin(alice.handle);
    const r = await w.callbackWith(PAGE_LOAD, await path(failed), failed.binding);
    expect([r.status, r.headers.get('location')]).toEqual([303, '/signin?error=provider']);
    expect(r.cookies).toEqual([CLEAR_BINDING]);

    expect(signInRows(w)).toEqual({ oauth: 0, web: 0, accounts: 0 });
    expect(
      w.as
        .sessions(ALICE)
        .concat(w.as.sessions(BOB))
        .filter((s) => s.revoked === null),
    ).toEqual([]);
  });

  it('under the allowlist policy a DID outside ATMUSIC_SIGNIN_DIDS is 403 signin_not_allowed at start and at the callback, its OAuth session is revoked and nothing is stored', async () => {
    const policy: { signinPolicy: 'allowlist'; signinDids: string[] } = {
      signinPolicy: 'allowlist',
      signinDids: [ALICE],
    };
    const w = await world({ signIn: policy });
    expect(w.app.config.signinPolicy).toBe('allowlist');
    expect(w.app.config.signinDids).toEqual([ALICE]);
    await w.addUser(ALICE, 'alice');
    const bob = await w.addUser(BOB, 'bob');

    // At start: the handle resolves to a refused DID; nothing reaches the AS.
    const atStart = await read(await w.start({ handle: bob.handle }));
    expect(atStart.status).toBe(403);
    expect(contract('POST', '/api/v1/auth/start', atStart)).toBe('valid');
    expect(atStart.body).toMatchObject({
      error: { code: 'signin_not_allowed', message: 'This account may not sign in here.' },
    });
    expect(atStart.cookies).toEqual([]);
    expect(w.count('oauth_states')).toBe(0);
    expect(w.as.count('/oauth/par')).toBe(0);

    // The policy answers before the DID document is needed: an unreachable directory does not change the refusal.
    w.state.intercept = (req) =>
      new URL(req.url).hostname === 'plc.directory' ? Promise.resolve(new Response('down', { status: 503 })) : null;
    expect((await w.start({ handle: bob.handle })).status).toBe(403);
    w.state.intercept = null;

    // At the callback: the DID was allowed when sign-in started and is refused when it completes.
    policy.signinDids = [ALICE, BOB];
    const { authorizeUrl, binding } = await w.begin(bob.handle);
    const back = await w.browse(authorizeUrl);
    policy.signinDids = [ALICE];
    const atCallback = await read(await w.callback(back, binding));
    expect(atCallback.status).toBe(403);
    expect(contract('GET', '/oauth/callback', atCallback)).toBe('valid');
    expect(atCallback.body).toMatchObject({ error: { code: 'signin_not_allowed' } });
    expect(atCallback.cookies).toEqual([CLEAR_BINDING]);
    // The code was exchanged, and the new session revoked at the AS and deleted here.
    expect(w.tokenSuccesses()).toBe(1);
    const bobAs = w.as.sessions(BOB);
    expect(bobAs).toHaveLength(1);
    expect(bobAs[0]?.revoked?.source).toBe('endpoint');
    expect(w.as.revocations).toMatchObject([{ source: 'endpoint', sub: BOB, sessionId: bobAs[0]?.id }]);
    // Nothing is stored for the DID: no session, account, web session, users row or snapshot job.
    expect(signInRows(w)).toEqual({ oauth: 0, web: 0, accounts: 0 });
    expect(w.count('users', 'did = ?', BOB)).toBe(0);
    expect(w.count('repo_jobs', 'did = ?', BOB)).toBe(0);
    expect(w.count('oauth_states')).toBe(0);
  });

  it('a first sign-in of a DID with zero records admits it for indexing and its snapshot sets indexing_state current', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    expect(await alice.repo.list(SCROBBLE)).toEqual([]);
    expect(w.count('users')).toBe(0);

    await w.signIn(alice);
    // Admitted at sign-in: an inactive users row and a pending snapshot job, from the notify source.
    expect(w.db.all('SELECT did, active, indexing_state FROM users')).toEqual([
      { did: ALICE, active: 0, indexing_state: 'recovering' },
    ]);
    expect(w.db.all("SELECT did, state, reason FROM repo_jobs WHERE kind = 'snapshot'")).toEqual([
      { did: ALICE, state: 'pending', reason: 'admission' },
    ]);
    expect(w.db.one("SELECT value FROM counters WHERE name = 'admitted' AND label = 'notify'")).toEqual({ value: 1 });

    // The sign-in armed the snapshot timer (SNAPSHOT_MIN_INTERVAL_MS from now); the core lane runs it
    // against the fake PDS.
    expect(w.db.one("SELECT due_at FROM timers WHERE name = 'snapshot'")).toEqual({ due_at: T0 + 1_000 });
    w.advance(1_000);
    for (let i = 0; i < 20; i++) {
      const row = w.db.one<{ s: string }>('SELECT indexing_state AS s FROM users WHERE did = ?', ALICE);
      if (row?.s === 'current') break;
      await w.app.composed.core.runAlarmNow();
    }
    expect(w.db.one('SELECT active, indexing_state, last_snapshot_at_ms FROM users WHERE did = ?', ALICE)).toEqual({
      active: 1,
      indexing_state: 'current',
      last_snapshot_at_ms: T0 + 1_000,
    });
    expect(w.count('scrobbles', 'did = ?', ALICE)).toBe(0);
    expect(w.pds.count('com.atproto.sync.getLatestCommit', ALICE)).toBeGreaterThanOrEqual(1);
    // Signing in again does not admit the DID a second time.
    await w.signIn(alice);
    expect(w.db.one("SELECT value FROM counters WHERE name = 'admitted' AND label = 'notify'")).toEqual({ value: 1 });
  });

  it('DELETE /api/v1/account/connection without CSRF is 403; with it the fake AS records a revocation, every web session, credential and link of the DID is gone and journaled, its queued operations are cancelled, the account is signed_out and the cookie is cleared', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const random = seededRandom(9);
    const deps = { db: w.db, clock: w.clock, random, revocations: w.revocations };

    const first = await w.signIn(alice);
    const token = await w.signIn(alice); // a second browser: two web sessions
    w.db.run(
      `INSERT INTO scrobbles (uri, cid, did, rkey, revision, artist, track, listened_at, created_at,
                             indexed_at, artist_key, track_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `at://${ALICE}/${SCROBBLE}/public-before-disconnect`,
      'bafy-public-record',
      ALICE,
      'public-before-disconnect',
      '3jzfcijpj2z2a',
      'Public artist',
      'Public track',
      '2026-01-15T11:00:00.000000000Z',
      '2026-01-15T11:00:00.000000000Z',
      '2026-01-15T12:00:00.000Z',
      'public artist',
      'public track',
    );
    const publicScrobblesBefore = w.db.all(
      'SELECT uri, cid, did, artist, track FROM scrobbles WHERE did = ? ORDER BY uri',
      ALICE,
    );
    const password = createAppPassword(deps, { did: ALICE, label: 'phone' });
    const lb = createLbToken(deps, { did: ALICE, label: 'navidrome' });
    const issued = createLastfmApp(
      { ...deps, box: createBox(w.secrets.encryptionKeys, random) },
      { did: ALICE, name: 'Mine' },
    );
    const lfm = createSession(deps, { did: ALICE, apiKey: issued.apiKey, clientName: 'Pano' });
    expect(createAuthorizedToken(deps, { did: ALICE, apiKey: issued.apiKey }).ok).toBe(true);
    w.db.run(
      `INSERT INTO linked_accounts (id, did, service, remote_user, credential_ciphertext, key_id, created_at_ms, updated_at_ms)
       VALUES ('link-1', ?, 'lastfm', 'alice_fm', x'00', 'e1', ?, ?)`,
      ALICE,
      T0,
      T0,
    );
    w.db.run(
      `INSERT INTO forward_outbox (id, link_id, did, kind, dedupe_key, payload_json, due_at, created_at_ms, updated_at_ms)
       VALUES ('fw-1', 'link-1', ?, 'scrobble', 'k-1', '{}', ?, ?, ?)`,
      ALICE,
      T0,
      T0,
      T0,
    );
    const m = { ...w.app.composed.core.deps };
    const queued = await enqueueScrobbleCreates(m, {
      did: ALICE,
      origin: 'web',
      inputs: [
        { artist: 'A', track: 'One', listenedAt: '2026-01-15T11:00:00Z' },
        { artist: 'A', track: 'Two', listenedAt: '2026-01-15T11:01:00Z' },
        { artist: 'A', track: 'Sent', listenedAt: '2026-01-15T11:02:00Z' },
      ],
    });
    if (!queued.ok) throw new Error('enqueue failed');
    const [one, two, sent] = queued.operations.map((o) => o.id) as [string, string, string];
    // `sent` has been attempted once already: it may exist on the PDS, so it is not cancelled.
    w.db.run("UPDATE operations SET attempts = 1, state = 'queued' WHERE id = ?", sent);
    const journalBefore = w.revocations.entries().length;
    const asBefore = w.as.revocations.length;
    const current = w.as.sessions(ALICE).find((s) => s.revoked === null);
    const cookie = `${SESSION_COOKIE}=${token}`;

    const refusals: Array<Record<string, string>> = [
      { cookie },
      { cookie, origin: TEST_PUBLIC_ORIGIN },
      { cookie, origin: TEST_PUBLIC_ORIGIN, 'x-csrf-token': '00'.repeat(32) },
    ];
    for (const headers of refusals) {
      const refused = await read(await w.app.fetch('/api/v1/account/connection', { method: 'DELETE', headers }));
      expect(refused.status).toBe(403);
      expect(contract('DELETE', '/api/v1/account/connection', refused)).toBe('valid');
      expect(refused.body).toMatchObject({ error: { code: 'csrf_failed' } });
      expect(refused.cookies).toEqual([]);
    }
    expect(w.count('web_sessions')).toBe(2);
    expect(w.count('app_passwords')).toBe(1);
    expect(w.as.revocations).toHaveLength(asBefore);
    expect(w.revocations.entries()).toHaveLength(journalBefore);
    const unauth = await read(await w.app.fetch('/api/v1/account/connection', { method: 'DELETE' }));
    expect(unauth.status).toBe(401);

    const res = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: { cookie, origin: TEST_PUBLIC_ORIGIN, 'x-csrf-token': await w.csrf(token) },
      }),
    );
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    expect(res.status).toBe(204);
    expect(res.body).toBe('');
    expect(res.cookies).toEqual([CLEAR_SESSION]);

    // The AS revoked the DID's current session.
    const upstream = w.as.revocations.slice(asBefore);
    expect(upstream).toHaveLength(1);
    expect(upstream[0]).toMatchObject({ source: 'endpoint', sub: ALICE, sessionId: current?.id, known: true });
    expect(w.as.sessions(ALICE).every((s) => s.revoked !== null)).toBe(true);
    // Everything of the DID is gone.
    for (const table of [
      'web_sessions',
      'oauth_sessions',
      'app_passwords',
      'lb_tokens',
      'lastfm_apps',
      'lastfm_sessions',
      'lastfm_tokens',
      'linked_accounts',
      'forward_outbox',
    ]) {
      expect([table, w.count(table, 'did = ?', ALICE)]).toEqual([table, 0]);
    }
    expect(w.db.all('SELECT uri, cid, did, artist, track FROM scrobbles WHERE did = ? ORDER BY uri', ALICE)).toEqual(
      publicScrobblesBefore,
    );
    // ...and each deletion is journaled.
    const journal = w.revocations.entries().slice(journalBefore);
    expect(journal.map((e) => e.kind).sort()).toEqual(
      [
        'account_disconnect',
        'app_password',
        'lastfm_app',
        'lastfm_session',
        'lb_token',
        'linked_account',
        'oauth_session',
        'web_session',
        'web_session',
      ].sort(),
    );
    expect(journal).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'web_session', hash: hashTokenHex(first), did: ALICE }),
        expect.objectContaining({ kind: 'web_session', hash: hashTokenHex(token), did: ALICE }),
        expect.objectContaining({ kind: 'app_password', id: password.id, did: ALICE }),
        expect.objectContaining({ kind: 'lb_token', id: lb.id, did: ALICE }),
        expect.objectContaining({ kind: 'lastfm_app', id: issued.apiKey, did: ALICE }),
        expect.objectContaining({ kind: 'lastfm_session', id: lfm.id, did: ALICE }),
        expect.objectContaining({ kind: 'linked_account', id: 'link-1', did: ALICE }),
      ]),
    );
    // Never-sent operations are cancelled; the attempted one waits blocked for a new sign-in.
    const states = Object.fromEntries(
      w.db.all<{ id: string; state: string }>('SELECT id, state FROM operations').map((r) => [r.id, r.state]),
    );
    expect(states).toEqual({ [one]: 'cancelled', [two]: 'cancelled', [sent]: 'blocked' });
    expect(w.count('listen_keys', 'operation_id IN (?, ?)', one, two)).toBe(0);
    expect(w.accountStatus(ALICE)).toBe('signed_out');
    // The cookie no longer works.
    expect((await w.sessionGet(token)).status).toBe(401);
    expect((await w.sessionGet(first)).status).toBe(401);
  });

  it('disconnect_effect: deletes the grant and cancels pending work before revocation finishes; a reconnect survives the late revoke', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const token = await w.signIn(alice);
    const csrf = await w.csrf(token);
    let guardedWrites = 0;
    const connection = { did: ALICE, ended: false, flows: 0, callbacks: 0, signIns: 0, signOutPending: false };
    const writer = sessionWriter(
      {
        did: ALICE,
        connection,
        fetchHandler: async () => {
          guardedWrites++;
          return new Response(null, { status: 200 });
        },
      },
      () => w.app.composed.app.auth.oauth.sessionStore.has(ALICE),
    );
    const queued = await enqueueScrobbleCreates(w.app.composed.core.deps, {
      did: ALICE,
      origin: 'web',
      inputs: [{ artist: 'A', track: 'Pending', listenedAt: '2026-01-15T11:00:00Z' }],
    });
    if (!queued.ok) throw new Error('enqueue failed');
    const operation = queued.operations[0]!;
    // A record that is already on the PDS, and the head of the repository that holds it.
    await alice.repo.put(SCROBBLE, '3kdisconnect0001', {
      $type: SCROBBLE,
      artist: 'A',
      track: 'Published',
      listenedAt: '2026-01-15T10:00:00Z',
      createdAt: '2026-01-15T10:00:00Z',
    });
    const repository = async () => ({ head: alice.repo.head?.cid, records: await alice.repo.list(SCROBBLE) });
    const before = await repository();
    expect(before.records).toHaveLength(1);
    let markReached!: () => void;
    const reached = new Promise<void>((resolve) => (markReached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    w.state.intercept = (req) => {
      if (new URL(req.url).pathname !== '/oauth/revoke') return null;
      markReached();
      return held.then(() => w.as.fetch(req));
    };
    const disconnect = w.app.fetch('/api/v1/account/connection', {
      method: 'DELETE',
      headers: { cookie: `${SESSION_COOKIE}=${token}`, origin: TEST_PUBLIC_ORIGIN, 'x-csrf-token': csrf },
    });
    await reached;
    const response = await read(await disconnect);
    expect(response.status).toBe(204);
    expect(response.cookies).toEqual([CLEAR_SESSION]);
    const localGone =
      w.count('oauth_sessions', 'did = ?', ALICE) === 0 &&
      w.count('web_sessions', 'did = ?', ALICE) === 0 &&
      w.db.one<{ state: string }>('SELECT state FROM operations WHERE id = ?', operation.id)?.state === 'cancelled';
    const whileRevoking = await repository();
    await expect(writer.fetchHandler('/x')).rejects.toThrow('sign-in required');
    expect(guardedWrites).toBe(0);
    const replacement = await w.signIn(alice);
    expect(w.count('oauth_sessions', 'did = ?', ALICE)).toBe(1);
    const replacementGrant = w.db.one<{ generation: number; ciphertext: string }>(
      'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
      ALICE,
    );
    release();
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    expect(response.status).toBe(204);
    expect(localGone).toBe(true);
    expect(whileRevoking).toEqual(before);
    expect(w.app.log.logs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'account_disconnect_revocation',
          upstreamOutcome: 'unconfirmed',
        }),
      ]),
    );
    expect((await w.sessionGet(token)).status).toBe(401);
    expect((await w.sessionGet(replacement)).status).toBe(200);
    expect(w.count('oauth_sessions', 'did = ?', ALICE)).toBe(1);
    expect(w.as.sessions(ALICE).filter((entry) => entry.revoked === null)).toHaveLength(1);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(['account_disconnect', 'oauth_session', 'web_session']);
    expect(await repository()).toEqual(before);
    expect(
      w.db.one<{ generation: number; ciphertext: string }>(
        'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
        ALICE,
      ),
    ).toEqual(replacementGrant);
  });

  it('disconnect_effect: a refresh already in flight cannot restore the deleted grant', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const token = await w.signIn(alice);
    const csrf = await w.csrf(token);
    let markRefresh!: () => void;
    const refreshReached = new Promise<void>((resolve) => (markRefresh = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let refreshHeld = false;
    w.state.intercept = (req) => {
      if (new URL(req.url).pathname !== '/oauth/token' || refreshHeld) return null;
      return w.as.fetch(req).then(async (response) => {
        if (response.status === 200) {
          refreshHeld = true;
          markRefresh();
          await held;
        }
        return response;
      });
    };
    const refresh = w.app.composed.app.auth.oauth.restore(ALICE, true);
    await refreshReached;
    const disconnected = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: { cookie: `${SESSION_COOKIE}=${token}`, origin: TEST_PUBLIC_ORIGIN, 'x-csrf-token': csrf },
      }),
    );
    expect(disconnected.status).toBe(204);
    expect(w.count('oauth_sessions', 'did = ?', ALICE)).toBe(0);
    expect(w.count('web_sessions', 'did = ?', ALICE)).toBe(0);
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    w.state.intercept = null;
    const replacement = await w.signIn(alice);
    const replacementGrant = w.db.one<{ generation: number; ciphertext: string }>(
      'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
      ALICE,
    );
    release();
    await expect(refresh).rejects.toThrow();
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    expect(
      w.db.one<{ generation: number; ciphertext: string }>(
        'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
        ALICE,
      ),
    ).toEqual(replacementGrant);
    expect(w.app.composed.app.auth.oauth.sessionStore.heldDids()).not.toContain(ALICE);
    expect((await w.sessionGet(token)).status).toBe(401);
    expect((await w.sessionGet(replacement)).status).toBe(200);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(w.as.sessions(ALICE).filter((session) => session.revoked === null)).toHaveLength(1);
    expect(w.as.revocations.filter((entry) => entry.source === 'endpoint')).toHaveLength(2);
    expect(w.count('oauth_sessions', 'did = ?', ALICE)).toBe(1);
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(['account_disconnect', 'oauth_session', 'web_session']);
  });

  it('disconnect_effect: authorize keeps the connection captured before its fresh identity check', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const cookie = await w.signIn(alice);
    const oauth = w.app.composed.app.auth.oauth;
    const identity = w.app.composed.core.deps.identity;
    const resolveDid = identity.resolveDid.bind(identity);
    let markReached!: () => void;
    const reached = new Promise<void>((resolve) => (markReached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    identity.resolveDid = async (...args) => {
      if (args[0] === ALICE && args[1]?.fresh === true) {
        markReached();
        await held;
      }
      return resolveDid(...args);
    };
    const parsBefore = parsAccepted(w);
    const authorize = oauth.authorize(alice.handle, { bindingHash: new Uint8Array(32).fill(7) });
    await reached;
    const disconnected = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: {
          cookie: `${SESSION_COOKIE}=${cookie}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(cookie),
        },
      }),
    );
    expect(disconnected.status).toBe(204);
    await oauth.drainPendingRevocations();
    identity.resolveDid = resolveDid;
    const replacement = await w.signIn(alice);
    const parsAtReconnect = parsAccepted(w);
    const replacementGrant = w.db.one<{ generation: number; ciphertext: string }>(
      'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
      ALICE,
    );
    release();
    await expect(authorize).rejects.toBeInstanceOf(EndedOAuthFlowError);
    expect(parsAtReconnect).toBe(parsBefore + 1);
    expect(parsAccepted(w)).toBe(parsAtReconnect);
    expect(w.count('oauth_states')).toBe(0);
    expect(
      w.db.one<{ generation: number; ciphertext: string }>(
        'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
        ALICE,
      ),
    ).toEqual(replacementGrant);
    expect(w.as.sessions(ALICE).filter((session) => session.revoked === null)).toHaveLength(1);
    expect((await w.sessionGet(replacement)).status).toBe(200);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(['account_disconnect', 'oauth_session', 'web_session']);
  });

  it('disconnect_effect: a late PAR response cannot recreate pending state after reconnect', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const cookie = await w.signIn(alice);
    const oauth = w.app.composed.app.auth.oauth;
    let markReached!: () => void;
    const reached = new Promise<void>((resolve) => (markReached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    w.state.intercept = (req) => {
      if (new URL(req.url).pathname !== '/oauth/par') return null;
      return w.as.fetch(req).then(async (response) => {
        markReached();
        await held;
        return response;
      });
    };
    const oldAuthorize = oauth.authorize(alice.handle, { bindingHash: new Uint8Array(32).fill(8) });
    await reached;
    const disconnected = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: {
          cookie: `${SESSION_COOKIE}=${cookie}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(cookie),
        },
      }),
    );
    expect(disconnected.status).toBe(204);
    await oauth.drainPendingRevocations();
    w.state.intercept = null;
    const replacement = await w.signIn(alice);
    const replacementGrant = w.db.one<{ generation: number; ciphertext: string }>(
      'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
      ALICE,
    );
    release();
    await expect(oldAuthorize).rejects.toBeInstanceOf(EndedOAuthFlowError);
    expect(w.count('oauth_states')).toBe(0);
    expect(
      w.db.one<{ generation: number; ciphertext: string }>(
        'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
        ALICE,
      ),
    ).toEqual(replacementGrant);
    expect(w.as.sessions(ALICE).filter((session) => session.revoked === null)).toHaveLength(1);
    expect((await w.sessionGet(replacement)).status).toBe(200);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(['account_disconnect', 'oauth_session', 'web_session']);
  });

  it('disconnect_effect: abandoned authorization flows leave no connection map entry', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const oauth = w.app.composed.app.auth.oauth;
    for (let n = 0; n < 3; n += 1) {
      await w.begin(alice.handle);
      expect(w.count('oauth_states')).toBe(n + 1);
      expect(oauth.sessionStore.hasConnection(ALICE)).toBe(false);
    }
  });

  it.each([
    ['checks the identity', '/oauth/token'],
    ['revokes the grant it refused', '/oauth/revoke'],
  ])('a disconnect while the callback %s sends the browser back to sign in again', async (_step, heldPath) => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const cookie = await w.signIn(alice);
    const csrf = await w.csrf(cookie);
    const pending = await w.begin(alice.handle);
    const callback = await w.browse(pending.authorizeUrl);
    const reached = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const hold = () => {
      w.state.intercept = (req) => {
        if (new URL(req.url).pathname !== heldPath) return null;
        w.state.intercept = null;
        return w.as.fetch(req).then(async (response) => {
          reached.resolve();
          await held.promise;
          return response;
        });
      };
    };
    if (heldPath === '/oauth/token') hold();
    else {
      // The OAuth library's own lookup passes; the callback's check after it finds a moved identity.
      const identity = w.app.composed.core.deps.identity;
      const resolveDid = identity.resolveDid.bind(identity);
      let fresh = 0;
      identity.resolveDid = async (...args) => {
        if (args[1]?.fresh !== true || ++fresh !== 2) return resolveDid(...args);
        hold();
        throw new IdentityError('did_mismatch', 'the identity moved');
      };
    }
    const answer = w.callbackWith(PAGE_LOAD, callback, pending.binding);
    await reached.promise;
    const disconnected = await w.app.fetch('/api/v1/account/connection', {
      method: 'DELETE',
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, origin: TEST_PUBLIC_ORIGIN, 'x-csrf-token': csrf },
    });
    expect(disconnected.status).toBe(204);
    held.resolve();
    const r = await answer;
    expect([r.status, r.headers.get('location')]).toEqual([303, '/signin?error=expired']);
    expect(r.cookies).toEqual([CLEAR_BINDING]);
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    expect(w.count('oauth_sessions', 'did = ?', ALICE)).toBe(0);
    expect(w.count('web_sessions', 'did = ?', ALICE)).toBe(0);
  });

  it('disconnect_effect: the outbox timer a sign-in started still publishes for others after that account disconnects', async () => {
    let timer: (() => Promise<unknown>) | null = null;
    // A timer runs in the async context it was set in, as this function does.
    const w = await world({
      signIn: { signinPolicy: 'allowlist', signinDids: [ALICE, BOB] },
      onAccountActive: () => (timer = AsyncResource.bind(() => w.runOutbox())),
      env: {
        LEXICON_PREFIX: OUTBOX_TEST_PREFIX,
        NAMESPACE_OWNERSHIP_REF: 'test-only: fake authority proof',
        NAMESPACE_PUBLICATION_REF: OUTBOX_TEST_PUBLICATION_REF,
      },
    });
    const alice = await w.addUser(ALICE, 'alice');
    const bob = await w.addUser(BOB, 'bob');
    const enqueue = async (did: string) => {
      const queued = await enqueueScrobbleCreates(w.app.composed.core.deps, {
        did,
        origin: 'web',
        inputs: [{ artist: 'A', track: 'Pending', listenedAt: '2026-01-15T11:00:00Z' }],
      });
      if (!queued.ok) throw new Error('enqueue failed');
      return queued.operations[0]!.id;
    };
    await w.signIn(alice);
    await w.signIn(bob);
    w.db.run("UPDATE operations SET state = 'blocked' WHERE id = ?", await enqueue(ALICE));
    const cookie = await w.signIn(alice);
    expect(timer).not.toBeNull();
    const bobs = await enqueue(BOB);
    const disconnected = await w.app.fetch('/api/v1/account/connection', {
      method: 'DELETE',
      headers: {
        cookie: `${SESSION_COOKIE}=${cookie}`,
        origin: TEST_PUBLIC_ORIGIN,
        'x-csrf-token': await w.csrf(cookie),
      },
    });
    expect(disconnected.status).toBe(204);
    await timer!();
    expect(w.db.one<{ state: string }>('SELECT state FROM operations WHERE id = ?', bobs)?.state).toBe('succeeded');
    expect(await bob.repo.list(`${OUTBOX_TEST_PREFIX}.scrobble`)).toHaveLength(1);
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
  });

  it('disconnect_effect: a late identity mismatch from an ended callback cannot revoke the replacement grant', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const cookie = await w.signIn(alice);
    const pending = await w.begin(alice.handle);
    const callback = await w.browse(pending.authorizeUrl);
    const identity = w.app.composed.core.deps.identity;
    const resolveDid = identity.resolveDid.bind(identity);
    let freshDidCalls = 0;
    let markReached!: () => void;
    const reached = new Promise<void>((resolve) => (markReached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    identity.resolveDid = async (...args) => {
      if (args[0] === ALICE && args[1]?.fresh === true) {
        freshDidCalls += 1;
        if (freshDidCalls === 2) {
          markReached();
          await held;
          throw new IdentityError('did_mismatch', 'held old callback identity mismatch');
        }
      }
      return resolveDid(...args);
    };
    const oldCallback = w.callback(callback, pending.binding);
    await reached;
    const disconnected = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: {
          cookie: `${SESSION_COOKIE}=${cookie}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(cookie),
        },
      }),
    );
    expect(disconnected.status).toBe(204);
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    identity.resolveDid = resolveDid;
    const replacement = await w.signIn(alice);
    const replacementGrant = w.db.one<{ generation: number; ciphertext: string }>(
      'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
      ALICE,
    );
    release();
    const refused = await read(await oldCallback);
    expect(refused.status).toBe(403);
    expect(refused.cookies.some((value) => value.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
    expect(
      w.db.one<{ generation: number; ciphertext: string }>(
        'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
        ALICE,
      ),
    ).toEqual(replacementGrant);
    expect(w.as.sessions(ALICE).filter((session) => session.revoked === null)).toHaveLength(1);
    expect((await w.sessionGet(replacement)).status).toBe(200);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(['account_disconnect', 'oauth_session', 'web_session']);
  });

  /** Disconnects the account `cookie` belongs to and waits for the background revocation. */
  const disconnect = async (w: World, cookie: string): Promise<void> => {
    const headers = {
      cookie: `${SESSION_COOKIE}=${cookie}`,
      origin: TEST_PUBLIC_ORIGIN,
      'x-csrf-token': await w.csrf(cookie),
    };
    expect((await w.app.fetch('/api/v1/account/connection', { method: 'DELETE', headers })).status).toBe(204);
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
  };
  /** Holds the answer of the next successful request to `path`, or answers it with `instead` once released. */
  const holdAnswer = (w: World, path: string, instead?: () => Response) => {
    const reached = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    w.state.intercept = (req) => {
      if (new URL(req.url).pathname !== path) return null;
      return (instead === undefined ? w.as.fetch(req) : Promise.resolve(instead())).then(async (response) => {
        if (instead === undefined && !response.ok) return response; // a DPoP nonce challenge
        w.state.intercept = null;
        reached.resolve();
        await held.promise;
        return response;
      });
    };
    return { reached: reached.promise, release: held.resolve };
  };
  const grantOf = (w: World, did: string) => ({
    status: w.accountStatus(did),
    stored: w.db.all('SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?', did),
    live: w.as.sessions(did).filter((session) => session.revoked === null).length,
  });

  it('disconnect_effect: a sign-in that returns another account leaves the connection of that account alone', async () => {
    const w = await world({ signIn: { signinPolicy: 'allowlist', signinDids: [ALICE, BOB] } });
    const alice = await w.addUser(ALICE, 'alice');
    const bob = await w.addUser(BOB, 'bob');
    const first = await w.signIn(bob);
    w.as.nextAuthorize({ sub: BOB });
    const pending = await w.begin(alice.handle);
    const callback = await w.browse(pending.authorizeUrl);
    const token = holdAnswer(w, '/oauth/token');
    const answer = w.callback(callback, pending.binding);
    await token.reached;
    await disconnect(w, first);
    await w.signIn(bob);
    const before = grantOf(w, BOB);
    expect(before).toMatchObject({ status: 'active', stored: [{}], live: 2 });
    const journal = w.revocations.entries();

    token.release();
    expect((await answer).status).toBe(403);
    expect(grantOf(w, BOB)).toEqual({ ...before, live: 1 });
    expect(w.revocations.entries()).toEqual(journal);
  });

  it('disconnect_effect: a sign-in that returns a disconnected account cannot give it access back', async () => {
    const w = await world({ signIn: { signinPolicy: 'allowlist', signinDids: [ALICE, BOB] } });
    const alice = await w.addUser(ALICE, 'alice');
    const bob = await w.addUser(BOB, 'bob');
    const aliceCookie = await w.signIn(alice);
    const bobCookie = await w.signIn(bob);
    w.as.nextAuthorize({ sub: BOB });
    const pending = await w.begin(alice.handle);
    const callback = await w.browse(pending.authorizeUrl);
    const token = holdAnswer(w, '/oauth/token');
    const answer = w.callback(callback, pending.binding);
    await token.reached;
    await disconnect(w, bobCookie);
    // The provider fails to revoke the unwanted session, and the other account disconnects meanwhile.
    const revoke = holdAnswer(w, '/oauth/revoke', () => new Response(null, { status: 500 }));
    token.release();
    await revoke.reached;
    await disconnect(w, aliceCookie);
    revoke.release();
    expect((await answer).status).toBe(403);
    expect(grantOf(w, BOB)).toMatchObject({ status: 'signed_out', stored: [] });
    await expect(w.app.composed.app.auth.oauth.restore(BOB, false)).rejects.toThrow();
  });

  /** Holds the callback's own identity check, the second fresh lookup of a sign-in; the OAuth library's comes first. */
  const holdIdentityCheck = (w: World, failure?: () => Error, nth = 2) => {
    const identity = w.app.composed.core.deps.identity;
    const resolveDid = identity.resolveDid.bind(identity);
    const reached = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    let fresh = 0;
    identity.resolveDid = async (...args) => {
      if (args[1]?.fresh !== true || ++fresh !== nth) return resolveDid(...args);
      reached.resolve();
      await held.promise;
      if (failure !== undefined) throw failure();
      return resolveDid(...args);
    };
    return { reached: reached.promise, release: held.resolve };
  };
  /** The provider ends the account's session, and the next refresh here finds out. */
  const loseSession = async (w: World) => {
    w.as.revokeSession(ALICE);
    await expect(w.app.composed.app.auth.oauth.restore(ALICE, true)).rejects.toThrow();
  };

  it.each([
    { next: 'nothing else happens', status: 'reauth_required', journal: ['oauth_session'] },
    { next: 'the owner signs out everywhere', status: 'signed_out', journal: ['oauth_session', 'web_session'] },
    {
      next: 'the owner disconnects',
      status: 'signed_out',
      journal: ['oauth_session', 'account_disconnect', 'web_session'],
    },
  ])('disconnect_effect: a session lost during the last check of a sign-in is journaled when $next', async (c) => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const cookie = await w.signIn(alice);
    const pending = await w.begin(alice.handle);
    const callback = await w.browse(pending.authorizeUrl);
    const check = holdIdentityCheck(w);
    const answer = w.callbackWith(PAGE_LOAD, callback, pending.binding);
    await check.reached;
    await loseSession(w);
    expect(w.revocations.entries().map((entry) => entry.kind)).toEqual(['oauth_session']);
    expect(w.accountStatus(ALICE)).toBe('reauth_required');
    if (c.next === 'the owner disconnects') await disconnect(w, cookie);
    if (c.next === 'the owner signs out everywhere') {
      const headers = {
        cookie: `${SESSION_COOKIE}=${cookie}`,
        origin: TEST_PUBLIC_ORIGIN,
        'x-csrf-token': await w.csrf(cookie),
        'content-type': 'application/json',
      };
      const body = JSON.stringify({ everywhere: true });
      expect((await w.app.fetch('/api/v1/auth/logout', { method: 'POST', headers, body })).status).toBe(204);
    }
    check.release();
    const r = await answer;
    expect([r.status, r.headers.get('location')]).toEqual([303, '/signin?error=expired']);
    expect(r.cookies).toEqual([CLEAR_BINDING]);
    expect(grantOf(w, ALICE)).toEqual({ status: c.status, stored: [], live: 0 });
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(c.journal.sort());
  });

  it('disconnect_effect: a session lost during a sign-in stays stored when the journal cannot record it', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    await w.signIn(alice);
    const pending = await w.begin(alice.handle);
    const callback = await w.browse(pending.authorizeUrl);
    const check = holdIdentityCheck(w);
    const answer = w.callback(callback, pending.binding);
    await check.reached;
    const record = vi.spyOn(w.revocations, 'record').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await loseSession(w);
    expect(record).toHaveBeenCalledOnce();
    expect(grantOf(w, ALICE)).toMatchObject({ status: 'active', stored: [{}] });
    check.release();
    await answer;
    await loseSession(w);
    expect(grantOf(w, ALICE)).toMatchObject({ status: 'reauth_required', stored: [] });
    expect(w.revocations.entries().map((entry) => entry.kind)).toEqual(['oauth_session']);
  });

  it.each([
    { first: 'succeeds', location: '/' },
    { first: 'finds that the identity moved', location: '/signin?error=mismatch' },
    { first: 'loses its session', location: '/signin?error=expired' },
    { first: 'is still revoking the session before it', location: '/' },
  ])('disconnect_effect: a second sign-in of the same account succeeds when the first one $first', async (c) => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    await w.signIn(alice);
    const begin = async () => {
      const pending = await w.begin(alice.handle);
      return { path: await w.browse(pending.authorizeUrl), binding: pending.binding };
    };
    const [one, two] = [await begin(), await begin()];
    const moved = c.first === 'finds that the identity moved';
    const hold =
      c.first === 'is still revoking the session before it'
        ? holdAnswer(w, '/oauth/revoke')
        : holdIdentityCheck(w, moved ? () => new IdentityError('did_mismatch', 'the identity moved') : undefined);
    const first = w.callbackWith(PAGE_LOAD, one.path, one.binding);
    await hold.reached;
    const second = w.callbackWith(PAGE_LOAD, two.path, two.binding);
    // Time enough to finish, if it did not wait for the first one.
    const waiting = new Promise((resolve) => setTimeout(() => resolve('waiting'), 250));
    expect(await Promise.race([second, waiting])).toBe('waiting');
    if (c.first === 'loses its session') await loseSession(w);
    const webSessions = w.count('web_sessions');
    hold.release();
    expect((await first).headers.get('location')).toBe(c.location);
    expect((await second).headers.get('location')).toBe('/');
    expect(grantOf(w, ALICE)).toMatchObject({ status: 'active', stored: [{}], live: 1 });
    expect(w.count('web_sessions')).toBe(webSessions + (c.location === '/' ? 2 : 1));
  });

  it.each([
    { work: 'a token refresh', journal: [] },
    { work: 'a sign-out', journal: ['web_session'] },
  ])(
    'disconnect_effect: $work that starts while a sign-in replaces the session leaves the new one alone',
    async (c) => {
      const w = await world();
      const alice = await w.addUser(ALICE, 'alice');
      const cookie = await w.signIn(alice);
      const csrf = await w.csrf(cookie);
      w.advance(3_700_000); // the access token has expired
      const pending = await w.begin(alice.handle);
      const callback = await w.browse(pending.authorizeUrl);
      const revoke = holdAnswer(w, '/oauth/revoke');
      const answer = w.callbackWith(PAGE_LOAD, callback, pending.binding);
      await revoke.reached;
      const { oauth } = w.app.composed.app.auth;
      const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, origin: TEST_PUBLIC_ORIGIN, 'x-csrf-token': csrf };
      const other =
        c.work === 'a token refresh'
          ? oauth.restore(ALICE).then((session) => session.did)
          : w.app.fetch('/api/v1/auth/logout', { method: 'POST', headers }).then((r) => r.status);
      // Time enough to finish, if it did not wait for the sign-in.
      const waiting = new Promise((resolve) => setTimeout(() => resolve('waiting'), 250));
      expect(await Promise.race([other, waiting])).toBe('waiting');
      const check = holdIdentityCheck(w, undefined, 1); // the library's own lookup is over
      revoke.release();
      await check.reached;
      // The sign-in still has its last check before it, and no web session yet.
      expect(await other).toBe(c.work === 'a token refresh' ? ALICE : 204);
      expect(grantOf(w, ALICE)).toMatchObject({ status: 'active', stored: [{}], live: 1 });
      check.release();
      expect((await answer).headers.get('location')).toBe('/');
      expect(grantOf(w, ALICE)).toMatchObject({ status: 'active', stored: [{}], live: 1 });
      expect(w.revocations.entries().map((entry) => entry.kind)).toEqual(c.journal);
    },
  );

  it('disconnect_effect: the loss of a session that could not be written to the database is journaled', async () => {
    let full = false;
    const w = await world({
      wrapDb: (db) => ({
        one: (...args) => db.one(...args),
        all: (...args) => db.all(...args),
        tx: (fn) => db.tx(fn),
        run: (sql, ...args) => {
          if (full && sql.includes('INSERT INTO oauth_sessions')) throw new Error('disk full');
          return db.run(sql, ...args);
        },
      }),
    });
    const alice = await w.addUser(ALICE, 'alice');
    full = true;
    await w.signIn(alice);
    const { oauth } = w.app.composed.app.auth;
    expect(oauth.degraded()).toBe(true);
    expect(grantOf(w, ALICE)).toMatchObject({ status: 'active', stored: [], live: 1 });
    await loseSession(w);
    expect(oauth.degraded()).toBe(false);
    expect(w.accountStatus(ALICE)).toBe('reauth_required');
    expect(w.revocations.entries().map((entry) => entry.kind)).toEqual(['oauth_session']);
  });

  it('disconnect_effect: a sign-in that the policy refuses is refused as such when the timed check came first', async () => {
    const policy: SignInPolicy = { signinPolicy: 'allowlist', signinDids: [ALICE] };
    const w = await world({ signIn: policy });
    const alice = await w.addUser(ALICE, 'alice');
    await w.signIn(alice);
    const pending = await w.begin(alice.handle);
    const callback = await w.browse(pending.authorizeUrl);
    const check = holdIdentityCheck(w);
    const answer = w.callbackWith(PAGE_LOAD, callback, pending.binding);
    await check.reached;
    policy.signinDids = [];
    const { deps } = w.app.composed.core;
    const reconciled = await reconcileSignInPolicy(
      {
        db: w.db,
        clock: w.clock,
        log: deps.log,
        revocations: w.revocations,
        oauth: w.app.composed.app.auth.oauth,
      },
      policy,
    );
    expect(reconciled.signedOut).toEqual([ALICE]);
    check.release();
    const r = await answer;
    expect([r.status, r.headers.get('location')]).toEqual([303, '/signin?error=not_allowed']);
    expect(grantOf(w, ALICE)).toEqual({ status: 'signed_out', stored: [], live: 0 });
    expect(w.count('web_sessions')).toBe(0);
  });

  it('disconnect_effect: a late refusal of an old request does not put the old session cookie back', async () => {
    const w = await world({ cookieMutations: true });
    const alice = await w.addUser(ALICE, 'alice');
    const oldCookie = await w.signIn(alice);
    const headers = {
      cookie: `${SESSION_COOKIE}=${oldCookie}`,
      origin: TEST_PUBLIC_ORIGIN,
      'x-csrf-token': await w.csrf(oldCookie),
      'content-type': 'application/json',
    };
    const patch = (body: BodyInit) =>
      w.app.composed.handler(
        new Request(`${TEST_PUBLIC_ORIGIN}/api/v1/account`, {
          method: 'PATCH',
          headers,
          body,
          duplex: 'half',
        } as RequestInit),
        {
          peer: '127.0.0.1',
          rawTarget: '/api/v1/account',
          signal: new AbortController().signal,
          bodyBytesRead: () => 0,
        },
      );
    w.advance(SESSION_RENEW_AFTER_MS + 1);
    const late = heldBody('{"shareNowPlaying":"often"}');
    const pending = patch(late.body);
    await late.reached;
    await disconnect(w, oldCookie);
    await w.signIn(alice);
    late.release();
    const refused = await read(await pending);
    expect(refused.status).toBe(422);
    expect(refused.cookies).toEqual([]);
  });

  it('disconnect_effect: a token check that refreshes late cannot disturb a new connection', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const cookie = await w.signIn(alice);
    const session = await w.app.composed.app.auth.oauth.restore(ALICE, false);
    const token = holdAnswer(w, '/oauth/token');
    const info = session.getTokenInfo(true);
    await token.reached;
    await disconnect(w, cookie);
    await w.signIn(alice);
    const before = grantOf(w, ALICE);
    token.release();
    await expect(info).rejects.toThrow(EndedOAuthFlowError);
    expect(grantOf(w, ALICE)).toEqual(before);
    expect(before).toMatchObject({ status: 'active', stored: [{}], live: 1 });
  });

  it('disconnect_effect: an old callback cannot quiet the new connection session-loss journal', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const cookie = await w.signIn(alice);
    const pending = await w.begin(alice.handle);
    const callback = await w.browse(pending.authorizeUrl);
    const identity = w.app.composed.core.deps.identity;
    const resolveDid = identity.resolveDid.bind(identity);
    let freshDidCalls = 0;
    let markReached!: () => void;
    const reached = new Promise<void>((resolve) => (markReached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    identity.resolveDid = async (...args) => {
      if (args[0] === ALICE && args[1]?.fresh === true) {
        freshDidCalls += 1;
        if (freshDidCalls === 2) {
          markReached();
          await held;
          throw new IdentityError('did_mismatch', 'held old callback identity mismatch');
        }
      }
      return resolveDid(...args);
    };
    const oldCallback = w.callback(callback, pending.binding);
    await reached;
    const disconnected = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: {
          cookie: `${SESSION_COOKIE}=${cookie}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(cookie),
        },
      }),
    );
    expect(disconnected.status).toBe(204);
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    identity.resolveDid = resolveDid;
    const secondCookie = await w.signIn(alice);
    w.as.revokeSession(ALICE);
    await expect(w.app.composed.app.auth.oauth.restore(ALICE, true)).rejects.toThrow();
    expect(w.count('oauth_sessions', 'did = ?', ALICE)).toBe(0);
    expect(w.accountStatus(ALICE)).toBe('reauth_required');
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(['account_disconnect', 'oauth_session', 'oauth_session', 'web_session']);

    release();
    const refused = await read(await oldCallback);
    expect(refused.status).toBe(403);
    const replacement = await w.signIn(alice);
    const replacementGrant = w.db.one<{ generation: number; ciphertext: string }>(
      'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
      ALICE,
    );
    expect((await w.sessionGet(secondCookie)).status).toBe(200);
    expect((await w.sessionGet(replacement)).status).toBe(200);
    expect(
      w.db.one<{ generation: number; ciphertext: string }>(
        'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
        ALICE,
      ),
    ).toEqual(replacementGrant);
    expect(w.as.sessions(ALICE).filter((session) => session.revoked === null)).toHaveLength(1);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(['account_disconnect', 'oauth_session', 'oauth_session', 'web_session']);
  });

  it('disconnect_effect: shutdown bounds the total background revocation drain to five seconds', async () => {
    const w = await world({ signIn: { signinPolicy: 'open', signinDids: [] } });
    const alice = await w.addUser(ALICE, 'alice');
    const bob = await w.addUser(BOB, 'bob');
    const aliceCookie = await w.signIn(alice);
    const bobCookie = await w.signIn(bob);
    let startedCount = 0;
    let markReached!: () => void;
    const reached = new Promise<void>((resolve) => (markReached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    w.state.intercept = (req) => {
      if (new URL(req.url).pathname !== '/oauth/revoke') return null;
      startedCount += 1;
      if (startedCount === 2) markReached();
      return held.then(() => w.as.fetch(req));
    };
    for (const token of [aliceCookie, bobCookie]) {
      const response = await read(
        await w.app.fetch('/api/v1/account/connection', {
          method: 'DELETE',
          headers: {
            cookie: `${SESSION_COOKIE}=${token}`,
            origin: TEST_PUBLIC_ORIGIN,
            'x-csrf-token': await w.csrf(token),
          },
        }),
      );
      expect(response.status).toBe(204);
    }
    await reached;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const oauth = w.app.composed.app.auth.oauth;
    let drainFinished = false;
    const draining = oauth.drainPendingRevocations().then(() => (drainFinished = true));
    try {
      await vi.advanceTimersByTimeAsync(4_999);
      expect(drainFinished).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(drainFinished).toBe(true);
      expect(w.app.log.logs).toContainEqual(
        expect.objectContaining({ event: 'oauth_revocation_drain_timeout', pending: 2 }),
      );
    } finally {
      release();
      await draining;
    }
    await oauth.drainPendingRevocations();
    expect(w.as.sessions(ALICE).filter((session) => session.revoked === null)).toHaveLength(0);
    expect(w.as.sessions(BOB).filter((session) => session.revoked === null)).toHaveLength(0);
  });

  it('disconnect_effect: a pending authorization is removed and cannot sign in after disconnect', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const session = await w.signIn(alice);
    const pending = await w.begin(alice.handle);
    const callback = await w.browse(pending.authorizeUrl);
    const response = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: {
          cookie: `${SESSION_COOKIE}=${session}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(session),
        },
      }),
    );
    expect(response.status).toBe(204);
    expect(w.count('oauth_states')).toBe(0);
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    const refused = await read(await w.callback(callback, pending.binding));
    expect(refused.status).toBe(403);
    expect(refused.cookies).toEqual([expect.stringContaining(`${BINDING_COOKIE}=`)]);
    expect(refused.cookies.some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
    expect(signInRows(w)).toEqual({ oauth: 0, web: 0, accounts: 1 });
    expect(w.accountStatus(ALICE)).toBe('signed_out');
    const reconnected = await w.signIn(alice);
    expect((await w.sessionGet(reconnected)).status).toBe(200);
  });

  it('disconnect_effect: a callback from before disconnect is refused after reopening the same database', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'atmusic-disconnect-restart-'));
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
    let w: World | undefined;
    try {
      w = await world({
        env: {
          STATE_DIRECTORY: join(stateRoot, 'state'),
          XDG_RUNTIME_DIR: join(stateRoot, 'run'),
        },
      });
      const alice = await w.addUser(ALICE, 'alice');
      const session = await w.signIn(alice);
      const pending = await w.begin(alice.handle);
      const callback = await w.browse(pending.authorizeUrl);
      const disconnected = await read(
        await w.app.fetch('/api/v1/account/connection', {
          method: 'DELETE',
          headers: {
            cookie: `${SESSION_COOKIE}=${session}`,
            origin: TEST_PUBLIC_ORIGIN,
            'x-csrf-token': await w.csrf(session),
          },
        }),
      );
      expect(disconnected.status).toBe(204);
      await w.app.composed.app.auth.oauth.drainPendingRevocations();
      const dbPath = w.app.config.dbPath;
      await w.restart();
      expect(w.app.config.dbPath).toBe(dbPath);
      const refused = await read(await w.callback(callback, pending.binding));
      expect(refused.status).toBe(403);
      expect(refused.cookies.some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
      expect(w.count('oauth_sessions')).toBe(0);
      expect(w.count('web_sessions')).toBe(0);
      expect(w.accountStatus(ALICE)).toBe('signed_out');
      expect(
        w.revocations
          .entries()
          .map((entry) => entry.kind)
          .sort(),
      ).toEqual(['account_disconnect', 'oauth_session', 'web_session']);
    } finally {
      if (w !== undefined) await w.app.close();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('disconnect_effect: an old callback held at code exchange cannot replace a reconnected session and its grant is revoked', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const oldCookie = await w.signIn(alice);
    const queued = await enqueueScrobbleCreates(w.app.composed.core.deps, {
      did: ALICE,
      origin: 'web',
      inputs: [{ artist: 'A', track: 'Held', listenedAt: '2026-01-15T11:00:00Z' }],
    });
    if (!queued.ok) throw new Error('enqueue failed');
    const operation = queued.operations[0]!;
    w.db.run("UPDATE operations SET attempts = 1, state = 'blocked' WHERE id = ?", operation.id);
    const pending = await w.begin(alice.handle);
    const callback = await w.browse(pending.authorizeUrl);
    let exchangeStarted!: () => void;
    const reached = new Promise<void>((resolve) => (exchangeStarted = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let heldExchange = false;
    w.state.intercept = (req) => {
      if (new URL(req.url).pathname !== '/oauth/token' || heldExchange) return null;
      heldExchange = true;
      exchangeStarted();
      return held.then(() => w.as.fetch(req));
    };
    const callbackResponse = w.callback(callback, pending.binding);
    await reached;
    const disconnected = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: {
          cookie: `${SESSION_COOKIE}=${oldCookie}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(oldCookie),
        },
      }),
    );
    expect(disconnected.status).toBe(204);
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    const replacement = await w.signIn(alice);
    const replacementSession = await read(await w.sessionGet(replacement));
    const replacementOAuth = w.db.one<{ generation: number; ciphertext: string }>(
      'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
      ALICE,
    );
    const replacementWeb = w.db.all<{ token_hash: string }>(
      'SELECT hex(token_hash) AS token_hash FROM web_sessions WHERE did = ? ORDER BY token_hash',
      ALICE,
    );
    release();
    const refused = await read(await callbackResponse);
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    expect(refused.status).toBe(403);
    expect(refused.cookies.some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
    expect(w.count('oauth_sessions')).toBe(1);
    expect(w.count('web_sessions')).toBe(1);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(
      w.db.one<{ generation: number; ciphertext: string }>(
        'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
        ALICE,
      ),
    ).toEqual(replacementOAuth);
    expect(
      w.db.all<{ token_hash: string }>(
        'SELECT hex(token_hash) AS token_hash FROM web_sessions WHERE did = ? ORDER BY token_hash',
        ALICE,
      ),
    ).toEqual(replacementWeb);
    expect((await w.sessionGet(replacement)).status).toBe(200);
    expect(replacementSession.status).toBe(200);
    expect(w.as.sessions(ALICE).filter((session) => session.revoked === null)).toHaveLength(1);
    expect(w.db.one<{ state: string }>('SELECT state FROM operations WHERE id = ?', operation.id)?.state).toBe(
      'queued',
    );
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(['account_disconnect', 'oauth_session', 'web_session']);
  });

  it('disconnect_effect: a writer captured from the old grant cannot dispatch after reconnect', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const oldCookie = await w.signIn(alice);
    const oauth = w.app.composed.app.auth.oauth;
    const oldSession = await oauth.restore(ALICE, false);
    const writer = sessionWriter(oldSession, () => oauth.sessionStore.has(ALICE));
    const disconnected = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: {
          cookie: `${SESSION_COOKIE}=${oldCookie}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(oldCookie),
        },
      }),
    );
    expect(disconnected.status).toBe(204);
    await oauth.drainPendingRevocations();
    const replacement = await w.signIn(alice);
    const replacementGrant = w.db.one<{ generation: number; ciphertext: string }>(
      'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
      ALICE,
    );
    const writesBefore = w.calls.entries.filter((entry) =>
      entry.path.endsWith('/com.atproto.repo.createRecord'),
    ).length;
    const refused = await new PdsXrpc(writer, w.clock).procedure(
      'com.atproto.repo.createRecord',
      { repo: ALICE, collection: SCROBBLE, rkey: '3kdisconnect0002', record: {} },
      'create',
    );
    expect(refused).toMatchObject({ ok: false, failure: { kind: 'reauth', unsent: true } });
    // The runner therefore blocks nothing of the new connection.
    expect(writer.connection?.()).toBe('replaced');
    expect(w.calls.entries.filter((entry) => entry.path.endsWith('/com.atproto.repo.createRecord'))).toHaveLength(
      writesBefore,
    );
    expect(
      w.db.one<{ generation: number; ciphertext: string }>(
        'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
        ALICE,
      ),
    ).toEqual(replacementGrant);
    expect(w.as.sessions(ALICE).filter((entry) => entry.revoked === null)).toHaveLength(1);
    expect((await w.sessionGet(replacement)).status).toBe(200);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(['account_disconnect', 'oauth_session', 'web_session']);
  });

  it('disconnect_effect: a late DPoP invalid_token response cannot refresh the replacement grant', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const cookie = await w.signIn(alice);
    const oauth = w.app.composed.app.auth.oauth;
    const oldSession = await oauth.restore(ALICE, false);
    let markReached!: () => void;
    const reached = new Promise<void>((resolve) => (markReached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    w.state.intercept = (req) => {
      if (!new URL(req.url).pathname.endsWith('/com.atproto.repo.createRecord')) return null;
      markReached();
      return held.then(
        () =>
          new Response(null, {
            status: 401,
            headers: { 'WWW-Authenticate': 'DPoP error="invalid_token"' },
          }),
      );
    };
    const write = oldSession.fetchHandler('/xrpc/com.atproto.repo.createRecord', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: ALICE, collection: SCROBBLE, rkey: '3kdisconnect-a4', record: {} }),
    });
    await reached;
    const disconnected = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: {
          cookie: `${SESSION_COOKIE}=${cookie}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(cookie),
        },
      }),
    );
    expect(disconnected.status).toBe(204);
    await oauth.drainPendingRevocations();
    w.state.intercept = null;
    const replacement = await w.signIn(alice);
    const replacementGrant = w.db.one<{ generation: number; ciphertext: string }>(
      'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
      ALICE,
    );
    const tokenCalls = w.as.count('/oauth/token');
    release();
    expect((await write).status).toBe(401);
    await oauth.drainPendingRevocations();
    expect(w.as.count('/oauth/token')).toBe(tokenCalls);
    expect(
      w.db.one<{ generation: number; ciphertext: string }>(
        'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
        ALICE,
      ),
    ).toEqual(replacementGrant);
    expect(w.as.sessions(ALICE).filter((session) => session.revoked === null)).toHaveLength(1);
    expect((await w.sessionGet(replacement)).status).toBe(200);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(['account_disconnect', 'oauth_session', 'web_session']);
  });

  it('disconnect_effect: an old multi-request delete never dispatches its delete after reconnect', async () => {
    const w = await world({
      outbox: true,
      env: {
        LEXICON_PREFIX: OUTBOX_TEST_PREFIX,
        NAMESPACE_OWNERSHIP_REF: 'test-only: fake authority proof',
        NAMESPACE_PUBLICATION_REF: OUTBOX_TEST_PUBLICATION_REF,
      },
    });
    const alice = await w.addUser(ALICE, 'alice');
    const cookie = await w.signIn(alice);
    const created = await enqueueScrobbleCreates(w.app.composed.core.deps, {
      did: ALICE,
      origin: 'web',
      inputs: [{ artist: 'A', track: 'Delete race', listenedAt: '2026-01-15T11:00:00Z' }],
    });
    if (!created.ok) throw new Error('enqueue failed');
    await w.runOutbox();
    const create = created.operations[0]!;
    const uri = `at://${ALICE}/${create.collection}/${create.rkey}`;
    expect(await alice.repo.list(create.collection)).toHaveLength(1);
    const deletion = enqueueScrobbleDelete(w.app.composed.core.deps, { did: ALICE, uri, origin: 'web' });
    let readReached!: () => void;
    const reached = new Promise<void>((resolve) => (readReached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    w.state.intercept = (req) => {
      if (new URL(req.url).pathname !== '/xrpc/com.atproto.repo.getRecord') return null;
      return w.state.forward(req).then(async (response) => {
        readReached();
        await held;
        return response;
      });
    };
    const dispatch = w.runOutbox();
    await reached;
    const disconnected = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: {
          cookie: `${SESSION_COOKIE}=${cookie}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(cookie),
        },
      }),
    );
    expect(disconnected.status).toBe(204);
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    const replacement = await w.signIn(alice);
    const replacementGrant = w.db.one<{ generation: number; ciphertext: string }>(
      'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
      ALICE,
    );
    release();
    await dispatch;
    expect(w.calls.entries.filter((entry) => entry.path.endsWith('/com.atproto.repo.deleteRecord'))).toHaveLength(0);
    expect(await alice.repo.list(create.collection)).toHaveLength(1);
    expect(w.db.one<{ state: string }>('SELECT state FROM operations WHERE id = ?', deletion.id)?.state).not.toBe(
      'blocked',
    );
    expect(
      w.db.one<{ generation: number; ciphertext: string }>(
        'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
        ALICE,
      ),
    ).toEqual(replacementGrant);
    expect(w.as.sessions(ALICE).filter((entry) => entry.revoked === null)).toHaveLength(1);
    expect((await w.sessionGet(replacement)).status).toBe(200);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(['account_disconnect', 'oauth_session', 'web_session']);
  });

  it.each([
    { answer: 'arrives and the owner stays away', reconnect: false, lost: false },
    { answer: 'arrives after the owner signed in again', reconnect: true, lost: false },
    { answer: 'is lost', reconnect: false, lost: true },
  ])('disconnect_effect: a write that left before the disconnect stays counted when its answer $answer', async (c) => {
    const w = await world({
      outbox: true,
      env: {
        LEXICON_PREFIX: OUTBOX_TEST_PREFIX,
        NAMESPACE_OWNERSHIP_REF: 'test-only: fake authority proof',
        NAMESPACE_PUBLICATION_REF: OUTBOX_TEST_PUBLICATION_REF,
      },
    });
    const alice = await w.addUser(ALICE, 'alice');
    const cookie = await w.signIn(alice);
    const created = await enqueueScrobbleCreates(w.app.composed.core.deps, {
      did: ALICE,
      origin: 'web',
      inputs: [{ artist: 'A', track: 'Confirmed late', listenedAt: '2026-01-15T11:00:00Z' }],
    });
    if (!created.ok) throw new Error('enqueue failed');
    const create = created.operations[0]!;
    const operation = () =>
      w.db.one<{ state: string; attempts: number; last_error: string | null; result_cid: string | null }>(
        'SELECT state, attempts, last_error, result_cid FROM operations WHERE id = ?',
        create.id,
      );
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    w.state.intercept = (req) => {
      if (new URL(req.url).pathname !== '/xrpc/com.atproto.repo.createRecord') return null;
      return w.state.forward(req).then(async (response) => {
        // The first answer only names the nonce to use.
        if (!response.ok) return response;
        reached.resolve();
        await release.promise;
        if (c.lost) throw new TransportError('timeout', 'the answer was lost');
        return response;
      });
    };
    const dispatch = w.runOutbox();
    await reached.promise;
    expect(await alice.repo.list(create.collection)).toHaveLength(1);
    const disconnected = await w.app.fetch('/api/v1/account/connection', {
      method: 'DELETE',
      headers: {
        cookie: `${SESSION_COOKIE}=${cookie}`,
        origin: TEST_PUBLIC_ORIGIN,
        'x-csrf-token': await w.csrf(cookie),
      },
    });
    expect(disconnected.status).toBe(204);
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    w.state.intercept = null;
    if (c.reconnect) await w.signIn(alice);
    release.resolve();
    await dispatch;
    expect(operation()).toMatchObject(
      c.lost
        ? { state: 'queued', attempts: 1, last_error: 'upstream_transport_error' }
        : { state: 'succeeded', attempts: 1, last_error: null },
    );
    expect(w.accountStatus(ALICE)).toBe(c.reconnect ? 'active' : 'signed_out');

    // The owner deletes a confirmed record elsewhere, and a later sign-in must not bring it back. After a
    // lost answer the write is sent again, and the PDS still ends with one record.
    if (!c.lost) await alice.repo.delete(create.collection, create.rkey as string);
    if (!c.reconnect) await w.signIn(alice);
    const creates = () => w.calls.entries.filter((entry) => entry.path.endsWith('/com.atproto.repo.createRecord'));
    const before = creates().length;
    w.advance(60 * 60 * 1000);
    await w.runOutbox();
    expect(creates().length > before).toBe(c.lost);
    expect(operation()).toMatchObject({ state: 'succeeded', attempts: c.lost ? 2 : 1 });
    expect(await alice.repo.list(create.collection)).toHaveLength(c.lost ? 1 : 0);
    expect(w.accountStatus(ALICE)).toBe('active');
  });

  it.each(both(REMOVALS))(
    'disconnect_effect: a $kind reported gone $when the next sign-in is never removed from a later record',
    async (c) => {
      const w = await outboxWorld();
      const id = await admitRemoval(w, c);
      await w.alice.repo.delete(c.collection, HELD_RKEY);
      const held = w.holdAnswer('com.atproto.repo.getRecord');
      const dispatch = w.runOutbox();
      await held.reached;
      await w.disconnect();
      if (c.first) await w.signInAgain();
      held.release();
      await dispatch;
      expect(w.operation(id)).toMatchObject({ removal_reached: 'absent' });

      await w.alice.repo.put(c.collection, HELD_RKEY, c.record);
      if (!c.first) await w.signInAgain();
      w.advance(10 * 60 * 1000);
      await w.runOutbox();
      expect(w.operation(id)).toMatchObject({ state: 'succeeded' });
      expect((await w.alice.repo.getRecord(c.collection, HELD_RKEY))?.value).toEqual(c.record);
      expect(w.answers(c.write)).toBe(0);
    },
  );

  it.each(both(REMOVALS))(
    'disconnect_effect: removing a $kind goes on when its read is answered $when the next sign-in',
    async (c) => {
      const w = await outboxWorld();
      const id = await admitRemoval(w, c);
      const held = w.holdAnswer('com.atproto.repo.getRecord');
      const dispatch = w.runOutbox();
      await held.reached;
      await w.disconnect();
      if (c.first) await w.signInAgain();
      // Another write moves the repository on, so a removal counted as sent could not be sent again.
      await w.alice.repo.put(`${OUTBOX_TEST_PREFIX}.scrobble`, '3lb2otherrec2', REMOVALS[0].record);
      held.release();
      await dispatch;
      expect(w.answers(c.write)).toBe(0);
      expect(w.operation(id).removal_send_state).not.toBe('pending');

      if (!c.first) await w.signInAgain();
      await w.runOutbox();
      expect(w.operation(id)).toMatchObject({ state: 'succeeded', attempts: 1 });
      expect(w.answers(c.write)).toBe(1);
    },
  );

  it.each(both(REMOVALS))(
    'disconnect_effect: removing a $kind goes on when its write is refused $when the next sign-in',
    async (c) => {
      const w = await outboxWorld();
      const id = await admitRemoval(w, c);
      const held = w.holdAnswer(c.write, async (req) => {
        // Another write overtakes the removal, which the PDS then refuses with InvalidSwap.
        await w.alice.repo.put(`${OUTBOX_TEST_PREFIX}.scrobble`, '3lb2otherrec2', REMOVALS[0].record);
        return w.state.forward(req);
      });
      const dispatch = w.runOutbox();
      await held.reached;
      await w.disconnect();
      if (c.first) await w.signInAgain();
      held.release();
      await dispatch;
      expect(w.operation(id).removal_send_state).toBe('rejected');

      if (!c.first) await w.signInAgain();
      w.advance(10_000);
      await w.runOutbox();
      expect(w.operation(id)).toMatchObject({ state: 'succeeded' });
      expect(w.answers(c.write)).toBe(2);
    },
  );

  it.each(
    both(
      WRITES.flatMap((c) => [
        { ...c, refusal: 'an expired token', status: 400, error: 'ExpiredToken' },
        { ...c, refusal: 'a missing sign-in', status: 401, error: 'AuthenticationRequired' },
        { ...c, refusal: 'a missing scope', status: 403, error: 'InsufficientScope' },
      ]),
    ),
  )('disconnect_effect: $refusal of the old grant, read $when the next sign-in, costs $work nothing', async (c) => {
    const w = await outboxWorld();
    const id = await c.admit(w);
    // Its tenth attempt: if the refusal counted, the operation would fail for good.
    w.db.run('UPDATE operations SET attempts = 9 WHERE id = ?', id);
    const body = heldBody(JSON.stringify({ error: c.error }));
    const held = w.holdAnswer(
      c.write,
      w.instead(() => new Response(body.body, { status: c.status, headers: { 'content-type': 'application/json' } })),
    );
    // The status arrives at once; the body, which names the refusal, does not.
    held.release();
    const dispatch = w.runOutbox();
    await held.reached;
    await w.disconnect();
    if (c.first) await w.signInAgain();
    const second = c.first ? await w.scrobble('Second') : null;
    body.release();
    await dispatch;
    expect(w.operation(id)).toMatchObject({ state: c.first ? 'queued' : 'blocked', attempts: 9 });
    if (second !== null) expect(w.operation(second.id)).toMatchObject({ state: 'queued', attempts: 0 });

    if (!c.first) await w.signInAgain();
    expect(w.accountStatus(ALICE)).toBe('active');
    await w.runOutbox();
    expect(w.operation(id)).toMatchObject({ state: 'succeeded', attempts: 10 });
  });

  it.each(
    both(
      WRITES.flatMap((c) => [
        { ...c, unknown: false, send: 'the first send' },
        ...(c.removal ? [{ ...c, unknown: true, send: 'a repeated send' }] : []),
      ]).flatMap((c) => [
        { ...c, answer: 'a rate limit', body: () => JSON.stringify({ error: 'RateLimitExceeded' }) },
        {
          ...c,
          answer: 'a rate limit that breaks off',
          body: () =>
            new ReadableStream({ pull: (controller) => controller.error(new TransportError('connect', 'reset')) }),
        },
      ]),
    ),
  )('disconnect_effect: $answer on $send of $work, answered $when the next sign-in, counts', async (c) => {
    const w = await outboxWorld();
    const id = await c.admit(w);
    if (c.unknown) {
      // An outage leaves the first send unknown, so the same request goes again.
      w.holdAnswer(
        c.write,
        w.instead(() => Response.json({ error: 'InternalServerError' }, { status: 500 })),
      ).release();
      await w.runOutbox();
      expect(w.operation(id)).toMatchObject({ state: 'queued', attempts: 1, removal_send_state: 'pending' });
      w.advance(10_000);
    }
    const attempts = c.unknown ? 2 : 1;
    const held = w.holdAnswer(
      c.write,
      w.instead(() => new Response(c.body(), { status: 429, headers: { 'retry-after': '120' } })),
    );
    const dispatch = w.runOutbox();
    await held.reached;
    await w.disconnect();
    if (c.first) await w.signInAgain();
    held.release();
    await dispatch;
    const before = w.answers(c.write);
    expect(w.operation(id)).toMatchObject({ attempts, due_at: w.clock.nowMs() + 120_000 });
    if (!c.first) await w.signInAgain();
    w.advance(119_000);
    await w.runOutbox();
    expect(w.answers(c.write)).toBe(before);
    w.advance(1_000);
    await w.runOutbox();
    expect(w.operation(id)).toMatchObject({ state: 'succeeded', attempts: attempts + 1 });
  });

  it.each(
    both(
      WRITES.flatMap((c) => [
        {
          ...c,
          fate: 'breaks off',
          answer: () =>
            new Response(
              new ReadableStream({ pull: (controller) => controller.error(new TransportError('connect', 'reset')) }),
            ),
        },
        { ...c, fate: 'says nothing usable', answer: () => Response.json('done') },
      ]),
    ),
  )('disconnect_effect: $work whose answer $fate $when the next sign-in is not sent an eleventh time', async (c) => {
    const w = await outboxWorld();
    const id = await c.admit(w);
    w.db.run('UPDATE operations SET attempts = 9 WHERE id = ?', id);
    // The PDS carries the write out, but nobody gets to know.
    const held = w.holdAnswer(c.write, async (req) => {
      const response = await w.state.forward(req);
      return response.ok ? c.answer() : response;
    });
    const dispatch = w.runOutbox();
    await held.reached;
    await w.disconnect();
    if (c.first) await w.signInAgain();
    held.release();
    await dispatch;
    expect(w.operation(id).attempts).toBe(10);

    const sent = w.answers(c.write);
    if (!c.first) await w.signInAgain();
    w.advance(60 * 60 * 1000);
    await w.runOutbox();
    expect(w.answers(c.write)).toBe(sent);
    // From now on it only looks, and finds the write carried out. Without any answer, a create or setting ends here.
    const looks = c.removal || c.fate === 'says nothing usable';
    expect(w.operation(id)).toMatchObject({ state: looks ? 'succeeded' : 'failed', attempts: 10 });
  });

  it.each(both(REMOVALS))(
    'disconnect_effect: a tenth send that removes a $kind and never left, with an earlier one unknown, goes out $when the next sign-in',
    async (c) => {
      const w = await outboxWorld();
      const id = await admitRemoval(w, c);
      w.holdAnswer(
        c.write,
        w.instead(() => Response.json({ error: 'InternalServerError' }, { status: 500 })),
      ).release();
      await w.runOutbox();
      expect(w.operation(id)).toMatchObject({ state: 'queued', attempts: 1, removal_send_state: 'pending' });
      w.db.run('UPDATE operations SET attempts = 9 WHERE id = ?', id);
      w.advance(10_000);
      const sent = w.answers(c.write);

      const held = w.holdAnswer('com.atproto.repo.getRecord');
      const dispatch = w.runOutbox();
      await held.reached;
      await w.disconnect();
      if (c.first) await w.signInAgain();
      held.release();
      await dispatch;
      expect(w.answers(c.write)).toBe(sent);
      expect(w.operation(id)).toMatchObject({
        state: c.first ? 'queued' : 'blocked',
        attempts: 9,
        removal_send_state: 'pending',
      });

      if (!c.first) await w.signInAgain();
      await w.runOutbox();
      expect(w.answers(c.write)).toBe(sent + 1);
      expect(w.operation(id)).toMatchObject({ state: 'succeeded', attempts: 10 });
    },
  );

  it('disconnect_effect: an old held refresh cannot disturb a new grant publishing a scrobble', async () => {
    const w = await world({
      outbox: true,
      env: {
        LEXICON_PREFIX: OUTBOX_TEST_PREFIX,
        NAMESPACE_OWNERSHIP_REF: 'test-only: fake authority proof',
        NAMESPACE_PUBLICATION_REF: OUTBOX_TEST_PUBLICATION_REF,
      },
    });
    const alice = await w.addUser(ALICE, 'alice');
    const cookie = await w.signIn(alice);
    const oauth = w.app.composed.app.auth.oauth;
    const session = await oauth.restore(ALICE, false);
    const writer = sessionWriter(session, () => oauth.sessionStore.has(ALICE));
    w.advance(48 * 60 * 60 * 1000);
    let refreshStarted!: () => void;
    const reached = new Promise<void>((resolve) => (refreshStarted = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let heldRefresh = false;
    w.state.intercept = (req) => {
      if (new URL(req.url).pathname !== '/oauth/token' || heldRefresh) return null;
      heldRefresh = true;
      refreshStarted();
      return held.then(() => w.as.fetch(req));
    };
    const refresh = writer.fetchHandler('/xrpc/com.atproto.repo.createRecord', {
      method: 'POST',
      body: JSON.stringify({ repo: ALICE, collection: SCROBBLE, rkey: '3kdisconnect0005', record: {} }),
    });
    await reached;
    const disconnected = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: {
          cookie: `${SESSION_COOKIE}=${cookie}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(cookie),
        },
      }),
    );
    expect(disconnected.status).toBe(204);
    w.state.intercept = null;
    const replacement = await w.signIn(alice);
    const replacementGrant = w.db.one<{ generation: number; ciphertext: string }>(
      'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
      ALICE,
    );
    const created = await enqueueScrobbleCreates(w.app.composed.core.deps, {
      did: ALICE,
      origin: 'web',
      inputs: [{ artist: 'A', track: 'New grant', listenedAt: '2026-01-15T11:30:00Z' }],
    });
    if (!created.ok) throw new Error('enqueue failed');
    await w.runOutbox();
    const operation = created.operations[0]!;
    expect(w.db.one<{ state: string }>('SELECT state FROM operations WHERE id = ?', operation.id)?.state).toBe(
      'succeeded',
    );
    expect(await alice.repo.list(operation.collection)).toHaveLength(1);
    release();
    await expect(refresh).rejects.toThrow();
    await oauth.drainPendingRevocations();
    expect(
      w.db.one<{ generation: number; ciphertext: string }>(
        'SELECT generation, hex(ciphertext) AS ciphertext FROM oauth_sessions WHERE did = ?',
        ALICE,
      ),
    ).toEqual(replacementGrant);
    expect(w.as.sessions(ALICE).filter((entry) => entry.revoked === null)).toHaveLength(1);
    expect((await w.sessionGet(replacement)).status).toBe(200);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(
      w.revocations
        .entries()
        .map((entry) => entry.kind)
        .sort(),
    ).toEqual(['account_disconnect', 'oauth_session', 'web_session']);
  });

  it('disconnect_effect: an expired old writer held at refresh cannot write after disconnect', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const cookie = await w.signIn(alice);
    const oauth = w.app.composed.app.auth.oauth;
    const session = await oauth.restore(ALICE, false);
    const writer = sessionWriter(session, () => oauth.sessionStore.has(ALICE));
    w.advance(48 * 60 * 60 * 1000);
    let refreshStarted!: () => void;
    const reached = new Promise<void>((resolve) => (refreshStarted = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    w.state.intercept = (req) => {
      if (new URL(req.url).pathname !== '/oauth/token') return null;
      refreshStarted();
      return held.then(() => w.as.fetch(req));
    };
    const writesBefore = w.calls.entries.filter((entry) =>
      entry.path.endsWith('/com.atproto.repo.createRecord'),
    ).length;
    const write = writer.fetchHandler('/xrpc/com.atproto.repo.createRecord', {
      method: 'POST',
      body: JSON.stringify({ repo: ALICE, collection: SCROBBLE, rkey: '3kdisconnect0003', record: {} }),
    });
    await reached;
    const disconnected = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: {
          cookie: `${SESSION_COOKIE}=${cookie}`,
          origin: TEST_PUBLIC_ORIGIN,
          'x-csrf-token': await w.csrf(cookie),
        },
      }),
    );
    expect(disconnected.status).toBe(204);
    release();
    await expect(write).rejects.toThrow();
    await oauth.drainPendingRevocations();
    expect(w.calls.entries.filter((entry) => entry.path.endsWith('/com.atproto.repo.createRecord'))).toHaveLength(
      writesBefore,
    );
    expect(w.count('oauth_sessions', 'did = ?', ALICE)).toBe(0);
  });

  it('disconnect_effect: an upstream revocation failure still returns 204 after local deletion', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const token = await w.signIn(alice);
    const csrf = await w.csrf(token);
    const secretBody = 'provider-error-body-must-not-be-logged';
    w.state.intercept = (req) =>
      new URL(req.url).pathname === '/oauth/revoke' ? Promise.resolve(new Response(secretBody, { status: 500 })) : null;
    const response = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: { cookie: `${SESSION_COOKIE}=${token}`, origin: TEST_PUBLIC_ORIGIN, 'x-csrf-token': csrf },
      }),
    );
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    expect(response.status).toBe(204);
    expect(w.count('oauth_sessions', 'did = ?', ALICE)).toBe(0);
    expect(w.count('web_sessions', 'did = ?', ALICE)).toBe(0);
    expect((await w.sessionGet(token)).status).toBe(401);
    expect(w.as.sessions(ALICE).some((session) => session.revoked === null)).toBe(true);
    const logText = JSON.stringify(w.app.log.logs);
    expect(logText).not.toContain(secretBody);
    expect(logText).not.toContain(token);
    expect(w.app.log.logs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'account_disconnect_revocation',
          upstreamOutcome: 'unconfirmed',
        }),
      ]),
    );
  });

  it('signing in again while operations are queued and blocked ends with oauth_status active and the operations sent to the fake PDS, never reauth_required', async () => {
    const writes: Array<{ sql: string; rows: number }> = [];
    const w = await world({
      outbox: true,
      env: {
        LEXICON_PREFIX: OUTBOX_TEST_PREFIX,
        NAMESPACE_OWNERSHIP_REF: 'test-only: fake authority proof',
        // Shape-valid test fixture only; not evidence of production publication or review.
        NAMESPACE_PUBLICATION_REF: OUTBOX_TEST_PUBLICATION_REF,
      },
      wrapDb: (db) => ({
        all: (sql, ...p) => db.all(sql, ...p),
        one: (sql, ...p) => db.one(sql, ...p),
        tx: (fn) => db.tx(fn),
        run(sql, ...p) {
          const r = db.run(sql, ...p);
          writes.push({ sql, rows: r.rowsWritten });
          return r;
        },
      }),
    });
    const alice = await w.addUser(ALICE, 'alice');
    await w.signIn(alice);
    const m = w.app.composed.core.deps;
    const queued = await enqueueScrobbleCreates(m, {
      did: ALICE,
      origin: 'web',
      inputs: [
        { artist: 'A', track: 'Queued', listenedAt: '2026-01-15T11:00:00Z' },
        { artist: 'A', track: 'Blocked', listenedAt: '2026-01-15T11:01:00Z' },
      ],
    });
    if (!queued.ok) throw new Error('enqueue failed');
    const [a, b] = queued.operations.map((o) => o.id) as [string, string];
    w.db.run("UPDATE operations SET state = 'blocked', last_error = 'reauth_required' WHERE id = ?", b);
    const firstAs = w.as.sessions(ALICE)[0];
    writes.length = 0;

    await w.signIn(alice);
    expect(w.accountStatus(ALICE)).toBe('active');
    const states = () =>
      Object.fromEntries(
        w.db.all<{ id: string; state: string }>('SELECT id, state FROM operations').map((r) => [r.id, r.state]),
      );
    expect(states()).toEqual({ [a]: 'queued', [b]: 'queued' });
    // No statement of the re-sign-in ever set reauth_required or blocked anything.
    expect(
      writes.filter((x) => x.rows > 0 && /SET (oauth_status = 'reauth_required'|state = 'blocked')/.test(x.sql)),
    ).toEqual([]);
    // The previous AS session was replaced by the new one.
    expect(firstAs?.revoked?.source).toBe('endpoint');
    expect(w.as.sessions(ALICE).filter((s) => s.revoked === null)).toHaveLength(1);

    // The outbox (kicked by the sign-in) sends both creates to the fake PDS with the new session.
    expect(w.app.timers.pending().length).toBeGreaterThan(0);
    await w.app.composed.core.extensionAlarm();
    expect(states()).toEqual({ [a]: 'succeeded', [b]: 'succeeded' });
    const records = await alice.repo.list(`${OUTBOX_TEST_PREFIX}.scrobble`);
    expect(records.map((r) => (r.value as { track: string }).track).sort()).toEqual(['Blocked', 'Queued']);
    expect(w.accountStatus(ALICE)).toBe('active');
  });

  it('a PLC timeout during the callback binding check answers 502 oauth_upstream, sets no session cookie, and a retried sign-in succeeds without the fake AS having revoked the first new session', async () => {
    const w = await world();
    const alice = await w.addUser(ALICE, 'alice');
    const { authorizeUrl, binding } = await w.begin(alice.handle);
    const back = await w.browse(authorizeUrl);

    // The callback's first PLC request (the library's issuer check, through our identity module) is
    // answered; the second (our binding check) times out.
    let plcCalls = 0;
    w.state.intercept = (req) => {
      if (new URL(req.url).hostname !== 'plc.directory') return null;
      plcCalls += 1;
      if (plcCalls !== 2) return null;
      return Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'));
    };
    const r = await read(await w.callback(back, binding));
    w.state.intercept = null;
    expect(plcCalls).toBe(2);
    expect(r.status).toBe(502);
    expect(contract('GET', '/oauth/callback', r)).toBe('valid');
    expect(r.body).toMatchObject({
      error: { code: 'oauth_upstream', message: 'The authorization server or identity lookup failed.' },
    });
    expect(r.cookies).toEqual([CLEAR_BINDING]);
    expect(w.count('web_sessions')).toBe(0);
    // The new session is kept, here and at the AS: nothing was revoked.
    expect(w.as.revocations).toEqual([]);
    const firstNew = w.as.sessions(ALICE);
    expect(firstNew).toHaveLength(1);
    expect(firstNew[0]?.revoked).toBeNull();
    expect(w.count('oauth_sessions', 'did = ?', ALICE)).toBe(1);

    // The user retries and signs in.
    const token = await w.signIn(alice);
    const session = await read(await w.sessionGet(token));
    expect(session.status).toBe(200);
    expect(session.body).toMatchObject({ did: ALICE, status: 'active' });
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(w.count('web_sessions')).toBe(1);
    // The 502 revoked nothing; the only revocation is the library replacing that session on the
    // retry's own code exchange (oauth-client.js:196-205), after its new tokens were issued.
    expect(w.as.revocations).toMatchObject([{ source: 'endpoint', sub: ALICE, sessionId: firstNew[0]?.id }]);
    expect(w.as.sessions(ALICE).filter((s) => s.revoked === null)).toHaveLength(1);
    expect(w.tokenSuccesses()).toBe(2);
  });

  it.each([
    {
      label: 'logout everywhere',
      method: 'POST',
      path: '/api/v1/auth/logout',
      body: '{"everywhere":true}',
      logout: true,
    },
    {
      label: 'app password',
      method: 'POST',
      path: '/api/v1/account/app-passwords',
      body: '{"label":"Held password"}',
    },
    {
      label: 'ListenBrainz token',
      method: 'POST',
      path: '/api/v1/account/listenbrainz-tokens',
      body: '{"label":"Held token"}',
    },
    { label: 'Last.fm app', method: 'POST', path: '/api/v1/account/lastfm-apps', body: '{"name":"Held app"}' },
    {
      label: 'Last.fm approval',
      method: 'POST',
      path: '/api/v1/lastfm/authorize',
      body: `{"apiKey":"${'a'.repeat(32)}"}`,
    },
    {
      label: 'ListenBrainz link',
      method: 'POST',
      path: '/api/v1/links/listenbrainz',
      body: '{"token":"valid-held-listenbrainz-token"}',
    },
    {
      label: 'link patch',
      method: 'PATCH',
      path: '/api/v1/links/held-link',
      body: '{"forwardScrobbles":false}',
      patchLink: true,
    },
    {
      label: 'import job',
      method: 'POST',
      path: '/api/v1/imports',
      body: '{"source":"listenbrainz","username":"remote-user"}',
    },
    {
      label: 'import upload',
      method: 'POST',
      path: '/api/v1/imports/upload?source=listenbrainz_zip',
      body: 'PK\u0003\u0004held-upload',
      contentType: 'application/zip',
    },
    {
      label: 'scrobble',
      method: 'POST',
      path: '/api/v1/scrobbles',
      body: '{"artist":"Held","track":"Scrobble","listenedAt":"2026-01-15T11:00:00Z"}',
      idempotency: 'held-body-scrobble',
    },
    {
      label: 'love',
      method: 'PUT',
      path: '/api/v1/loves',
      body: '{"artist":"Held","track":"Love"}',
    },
    {
      label: 'indexing',
      method: 'PUT',
      path: '/api/v1/account/indexing',
      body: '{"indexing":"disabled"}',
    },
    {
      label: 'account profile',
      method: 'PATCH',
      path: '/api/v1/account',
      body: '{"shareNowPlaying":false}',
    },
  ])('disconnect_effect: a held cookie body for $label is fenced after reconnect', async (route) => {
    const w = await world({
      cookieMutations: true,
      env: {
        LEXICON_PREFIX: OUTBOX_TEST_PREFIX,
        NAMESPACE_OWNERSHIP_REF: 'test-only: fake authority proof',
        NAMESPACE_PUBLICATION_REF: OUTBOX_TEST_PUBLICATION_REF,
      },
    });
    const alice = await w.addUser(ALICE, 'alice');
    const oldCookie = await w.signIn(alice);
    if (route.patchLink === true) {
      const deps = w.app.composed.core.deps;
      const box = createBox(w.secrets.encryptionKeys, seededRandom(0x71));
      saveLink(
        { db: deps.db, clock: deps.clock, random: deps.random, box },
        { did: ALICE, service: 'listenbrainz', remoteUser: 'remote-user', credential: 'existing-token' },
      );
    }
    let linkInterceptor: ((req: Request) => Promise<Response> | null) | null = null;
    if (route.label === 'ListenBrainz link') {
      linkInterceptor = (req) => {
        const url = new URL(req.url);
        return url.pathname.endsWith('/1/validate-token')
          ? Promise.resolve(Response.json({ valid: true, user_name: 'remote-user' }))
          : null;
      };
      w.state.intercept = linkInterceptor;
    }
    const csrf = await w.csrf(oldCookie);
    // The session is due for renewal, so an answer could carry its cookie.
    w.advance(SESSION_RENEW_AFTER_MS + 1);
    const body = heldBody(route.body);
    const headers: Record<string, string> = {
      cookie: `${SESSION_COOKIE}=${oldCookie}`,
      origin: TEST_PUBLIC_ORIGIN,
      'x-csrf-token': csrf,
    };
    if (route.contentType !== undefined) headers['content-type'] = route.contentType;
    else if (route.method !== 'POST' || route.path !== '/api/v1/auth/logout')
      headers['content-type'] = 'application/json';
    if (route.idempotency !== undefined) headers['idempotency-key'] = route.idempotency;
    const request = new Request(`${TEST_PUBLIC_ORIGIN}${route.path}`, {
      method: route.method,
      headers,
      body: body.body,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    const pending = w.app.composed.handler(request, {
      peer: '127.0.0.1',
      rawTarget: route.path,
      signal: new AbortController().signal,
      bodyBytesRead: () => 0,
    });
    await body.reached;

    const disconnected = await read(
      await w.app.fetch('/api/v1/account/connection', {
        method: 'DELETE',
        headers: { cookie: `${SESSION_COOKIE}=${oldCookie}`, origin: TEST_PUBLIC_ORIGIN, 'x-csrf-token': csrf },
      }),
    );
    expect(disconnected.status).toBe(204);
    await w.app.composed.app.auth.oauth.drainPendingRevocations();
    w.state.intercept = null;
    const newCookie = await w.signIn(alice);
    if (linkInterceptor !== null) w.state.intercept = linkInterceptor;
    const beforeRows = databaseSnapshot(w);
    const beforeJournal = w.revocations.entries();
    body.release();
    const result = await read(await pending);

    expect(result.status).toBe(route.logout === true ? 204 : 401);
    expect(result.cookies).toEqual(route.logout === true ? [CLEAR_SESSION] : []);
    expect(databaseSnapshot(w)).toEqual(beforeRows);
    expect(w.revocations.entries()).toEqual(beforeJournal);
    expect(w.count('oauth_sessions', 'did = ?', ALICE)).toBe(1);
    expect((await w.sessionGet(newCookie)).status).toBe(200);
    expect(w.accountStatus(ALICE)).toBe('active');
    expect(w.as.sessions(ALICE).filter((session) => session.revoked === null)).toHaveLength(1);
  });
});
