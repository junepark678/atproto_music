// The SIGTERM drain (ADR 0005 §3.10; N3-07), driven through run() in-process
// with an injected exit, signal emitter, notify spawner, a 200 ms drain window
// and real timers (the drain window is a timer), plus createShutdown on its
// own for the production window.

import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type FixtureTransport, routerTransport } from '@atmusic/atproto/test-support/router-transport';
import { fixedClock } from '@atmusic/core/test-support/clock';
import { seededRandom } from '@atmusic/core/test-support/random';
import { afterEach, describe, expect, it } from 'vitest';
import { FIXTURE_PREFIX } from '../../src/config';
import type { Db } from '../../src/do/db';
import { enqueueHints, takeDue } from '../../src/do/ingest/hints';
import type { ConnectJetstream, JetstreamLink, LinkEvent } from '../../src/do/ingest/jetstream-socket';
import type { RouteDef } from '../../src/http/types';
import type { HostTimers } from '../../src/node/alarm';
import { nodeTimers } from '../../src/node/alarm';
import { PRODUCTION_DRAIN_MS, parseNodeConfig } from '../../src/node/config';
import { createServer } from '../../src/node/http-bridge';
import { type ExitCode, type RunningServer, run } from '../../src/node/run';
import { createShutdown, DEFAULT_DRAIN_MS, trackRequests } from '../../src/node/shutdown';
import { DatabaseLockedError, openSqliteDb } from '../../src/node/sqlite-db';
import { insertOperation } from '../../src/outbox/operations';
import { captureLog, testEnv, testSecretsDocument } from './support/app';
import { TEST_BUSY_TIMEOUT_MS } from './support/node-db';

const ORIGINAL_FETCH = globalThis.fetch;
const DRAIN_MS = 200;
const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
  globalThis.fetch = ORIGINAL_FETCH;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface FakeLink extends JetstreamLink {
  closes: Array<{ code: number | undefined; reason: string | undefined }>;
}

/** A Jetstream connector whose links stay open and record how they are closed. */
function recordingJetstream(): ConnectJetstream & { links: FakeLink[] } {
  const links: FakeLink[] = [];
  const connect: ConnectJetstream = async (url) => {
    let deliver: ((e: LinkEvent) => void) | null = null;
    const link: FakeLink = {
      url,
      closes: [],
      start(onEvent) {
        deliver = onEvent;
      },
      close(code, reason) {
        link.closes.push({ code, reason });
        deliver?.({ type: 'close', code: code ?? 1005, reason: reason ?? '' });
      },
    };
    links.push(link);
    return link;
  };
  return Object.assign(connect, { links });
}

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}
function deferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface SlowRoute {
  route: RouteDef;
  entered: Deferred;
  release: Deferred;
  aborted: () => boolean;
}

/** GET /api/v1/test/slow: waits for `release`, then answers 200 `done`. */
function slowRoute(): SlowRoute {
  const entered = deferred();
  const release = deferred();
  let aborted = false;
  return {
    entered,
    release,
    aborted: () => aborted,
    route: {
      method: 'GET',
      pattern: '/api/v1/test/slow',
      handler: async (req) => {
        req.signal.addEventListener('abort', () => {
          aborted = true;
        });
        entered.resolve();
        await release.promise;
        return new Response('done', { status: 200 });
      },
    },
  };
}

interface Started {
  result: Promise<ExitCode>;
  server: RunningServer;
  exits: ExitCode[];
  notes: string[];
  signals: EventEmitter;
  log: ReturnType<typeof captureLog>;
  jetstream: ReturnType<typeof recordingJetstream>;
  dbPath: string;
  dir: string;
}

async function startServer(route: RouteDef, existingDir?: string): Promise<Started> {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), 'atmusic-shutdown-'));
  if (existingDir === undefined) dirs.push(dir);
  const dist = join(dir, 'web', 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html>');
  const secrets = join(dir, 'secrets.json');
  writeFileSync(secrets, JSON.stringify(testSecretsDocument()));
  chmodSync(secrets, 0o600);
  const env = {
    ...testEnv(dir),
    ATMUSIC_ASSETS_DIR: dist,
    ATMUSIC_SECRETS_FILE: secrets,
    INGEST_MODE: 'socket',
    LEXICON_PREFIX: FIXTURE_PREFIX,
    NOTIFY_SOCKET: join(dir, 'notify.sock'),
  };
  const exits: ExitCode[] = [];
  const notes: string[] = [];
  const signals = new EventEmitter();
  const log = captureLog();
  const jetstream = recordingJetstream();
  let ready: (s: RunningServer) => void = () => {};
  const server = new Promise<RunningServer>((resolve) => {
    ready = resolve;
  });
  const result = run({
    argv: ['node', 'main.mjs', '--init'],
    env,
    exit: (code) => exits.push(code),
    clock: fixedClock(),
    random: seededRandom(7),
    busyTimeoutMs: TEST_BUSY_TIMEOUT_MS,
    drainMs: DRAIN_MS,
    log: log.logger,
    stdout: () => {},
    stderr: () => {},
    configOptions: { fixtureOrigins: true, allowFixturePrefix: true },
    transport: routerTransport({}) as FixtureTransport,
    connectJetstream: jetstream,
    timers: nodeTimers,
    signals,
    notifySpawner: async (states) => {
      notes.push(...states);
    },
    features: [{ name: 'test-slow', routes: [route] }],
    onReady: (s) => ready(s),
  });
  const started = await Promise.race([server, result.then((code) => Promise.reject(new Error(`run exited ${code}`)))]);
  cleanups.push(async () => {
    await started.shutdown('SIGTERM');
    await result;
  });
  // Ingestion is on: the Jetstream watchdog, due at start, opens a link.
  const deadline = Date.now() + 5_000;
  while (jetstream.links.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  return {
    result,
    server: started,
    exits,
    notes,
    signals,
    log,
    jetstream,
    dbPath: join(dir, 'state', 'atmusic.db'),
    dir,
  };
}

interface Answer {
  status: number;
  body: string;
}

/** A GET on its own connection; rejects when the connection is reset. */
function get(port: number, path: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}` }, agent: false },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          body += c;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function post(port: number, path: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ method: 'POST', host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => {
        body += c;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/** True when another connection can take the database lock (the server closed it). */
function databaseReleased(path: string): boolean {
  try {
    openSqliteDb(path, { busyTimeoutMs: 50 }).close();
    return true;
  } catch (error) {
    if (error instanceof DatabaseLockedError) return false;
    throw error;
  }
}

describe('shutdown', () => {
  it('drain_success: SIGTERM closes the listener, lets an in-flight write finish, and all three acknowledged writes remain after reopening the same database', async () => {
    // Two writes finish before the signal; the third is still in flight when it arrives.
    const entered = deferred();
    const release = deferred();
    let activeDb: Db | null = null;
    const writeRoute: RouteDef = {
      method: 'POST',
      pattern: '/api/v1/write',
      handler: async (req) => {
        if (activeDb === null) throw new Error('database is not ready');
        const id = new URL(req.url).searchParams.get('id')!;
        if (id === 'write-three') {
          entered.resolve();
          await release.promise;
        }
        insertOperation(
          activeDb,
          {
            id,
            did: 'did:plc:shutdownshutdownshutdown',
            kind: 'scrobble.create',
            origin: 'web',
            collection: 'com.example.atmusic.scrobble',
            rkey: `3m7${id}`,
            prepared: {
              record: {
                $type: 'com.example.atmusic.scrobble',
                artist: 'Test artist',
                track: id,
                listenedAt: '2026-01-15T11:59:00Z',
              },
              digest: id.padEnd(64, '0'),
            },
            dueAt: fixedClock().nowMs() + 60_000,
          },
          fixedClock().nowMs(),
        );
        return new Response(id, { status: 201 });
      },
    };
    const s = await startServer(writeRoute);
    activeDb = s.server.db as unknown as Db;
    s.server.db.run(
      `INSERT INTO accounts(did, username, oauth_status, import_share_pct, daily_listen_cap, created_at_ms, updated_at_ms)
       VALUES ('did:plc:shutdownshutdownshutdown', 'shutdown-owner', 'active', 50, 3000, ?, ?)`,
      fixedClock().nowMs(),
      fixedClock().nowMs(),
    );
    const port = s.server.address.port;
    expect(s.jetstream.links).toHaveLength(1);
    expect(s.jetstream.links[0]?.closes).toEqual([]);
    expect(databaseReleased(s.dbPath)).toBe(false);

    for (const id of ['write-one', 'write-two'])
      expect(await post(port, `/api/v1/write?id=${id}`)).toEqual({ status: 201, body: id });
    const inFlight = post(port, '/api/v1/write?id=write-three');
    await entered.promise;
    const signalledAt = Date.now();
    s.signals.emit('SIGTERM');
    // The listener closes at once: new connections are refused.
    const deadline = Date.now() + 1_000;
    while ((await accepts(port)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    expect(await accepts(port)).toBe(false);
    expect(s.exits).toEqual([]);
    release.resolve();
    expect(await inFlight).toEqual({ status: 201, body: 'write-three' });
    expect(await s.result).toBe(0);
    expect(Date.now() - signalledAt).toBeLessThan(DRAIN_MS + 2_000);
    expect(s.exits).toEqual([0]);
    expect(s.jetstream.links[0]?.closes.map((c) => c.code)).toEqual([1000]);
    expect(databaseReleased(s.dbPath)).toBe(true);
    expect(s.notes).toContain('STOPPING=1');
    expect(s.notes.indexOf('READY=1')).toBeLessThan(s.notes.indexOf('STOPPING=1'));
    const events = s.log.logs.map((l) => l.event);
    expect(events).toContain('shutdown.completed');
    expect(s.log.logs.find((l) => l.event === 'shutdown.completed')?.drained).toBe(true);
    expect(events).not.toContain('shutdown.drain_expired');
    // The order: listener, Jetstream, database.
    expect(events.indexOf('shutdown.started')).toBeLessThan(events.indexOf('sqlite.closed'));
    expect(events.indexOf('sqlite.closed')).toBeLessThan(events.indexOf('shutdown.completed'));
    const restarted = await startServer(writeRoute, s.dir);
    const durable = restarted.server.db.all<{ id: string }>(
      "SELECT id FROM operations WHERE id LIKE 'write-%' ORDER BY id",
    );
    expect(durable).toEqual([{ id: 'write-one' }, { id: 'write-three' }, { id: 'write-two' }]);
    await restarted.server.shutdown('SIGTERM');
    await restarted.result;
  });

  it('harness_isolation starts two composed listeners with separate databases and keeps their durable writes isolated', async () => {
    const first = await startServer({
      method: 'GET',
      pattern: '/api/v1/write',
      handler: async () => new Response('first'),
    });
    const second = await startServer({
      method: 'GET',
      pattern: '/api/v1/write',
      handler: async () => new Response('second'),
    });
    expect(first.dbPath).not.toBe(second.dbPath);
    expect(first.server.address.port).not.toBe(second.server.address.port);
    expect(await get(first.server.address.port, '/api/v1/write')).toEqual({ status: 200, body: 'first' });
    expect(await get(second.server.address.port, '/api/v1/write')).toEqual({ status: 200, body: 'second' });
    first.server.db.run('CREATE TABLE harness_marker (value TEXT NOT NULL)');
    first.server.db.run('INSERT INTO harness_marker VALUES (?)', 'first');
    second.server.db.run('CREATE TABLE harness_marker (value TEXT NOT NULL)');
    second.server.db.run('INSERT INTO harness_marker VALUES (?)', 'second');
    expect(first.server.db.all<{ value: string }>('SELECT value FROM harness_marker')).toEqual([{ value: 'first' }]);
    expect(second.server.db.all<{ value: string }>('SELECT value FROM harness_marker')).toEqual([{ value: 'second' }]);
    await first.server.shutdown('SIGTERM');
    await first.result;
    await second.server.shutdown('SIGTERM');
    await second.result;
    expect(databaseReleased(first.dbPath)).toBe(true);
    expect(databaseReleased(second.dbPath)).toBe(true);
  });

  it('a request still running when the injected drain window ends after SIGTERM is aborted, reports unfinished durable write operations, closes the database and exits; reopening the same database preserves the queued hint and operation; the production drain window is 25 s', async () => {
    const slow = slowRoute();
    const s = await startServer(slow.route);
    cleanups.push(async () => slow.release.resolve());
    const pendingHint = {
      did: 'did:plc:abcdefghijklmnopqrstuvwx',
      collection: 'app.bsky.feed.post',
      rkey: '3m7testshutdown',
      source: 'notify' as const,
      receiptMs: fixedClock().nowMs(),
      dueAt: fixedClock().nowMs() + 60_000,
    };
    const db = s.server.db as unknown as Db;
    const pendingDid = 'did:plc:shutdownshutdownshutdown';
    s.server.db.run(
      `INSERT INTO accounts(did, username, oauth_status, import_share_pct, daily_listen_cap, created_at_ms, updated_at_ms)
       VALUES (?, 'shutdown-owner', 'active', 50, 3000, ?, ?)`,
      pendingDid,
      fixedClock().nowMs(),
      fixedClock().nowMs(),
    );
    const operationIds = ['queued', 'running', 'blocked', 'succeeded', 'failed', 'cancelled'].map(
      (state) => `pending-${state}`,
    );
    for (const [index, state] of ['queued', 'running', 'blocked', 'succeeded', 'failed', 'cancelled'].entries()) {
      insertOperation(
        db,
        {
          id: operationIds[index]!,
          did: pendingDid,
          kind: 'scrobble.create',
          origin: 'web',
          collection: 'com.example.atmusic.scrobble',
          rkey: `3m7test${index}`,
          prepared: {
            record: {
              $type: 'com.example.atmusic.scrobble',
              artist: 'Test artist',
              track: `Pending ${state}`,
              listenedAt: '2026-01-15T11:59:00Z',
            },
            digest: `${index}`.repeat(64),
          },
          dueAt: fixedClock().nowMs() + 60_000,
        },
        fixedClock().nowMs(),
      );
      if (state !== 'queued')
        s.server.db.run('UPDATE operations SET state = ? WHERE id = ?', state, operationIds[index]!);
    }
    enqueueHints(db, [pendingHint]);
    const port = s.server.address.port;
    const inFlight = get(port, '/api/v1/test/slow').then(
      (answer) => ({ ok: true as const, answer }),
      (error: NodeJS.ErrnoException) => ({ ok: false as const, code: error.code }),
    );
    await slow.entered.promise;
    const signalledAt = Date.now();
    s.signals.emit('SIGTERM');
    expect(await s.result).toBe(0);
    const elapsed = Date.now() - signalledAt;
    expect(elapsed).toBeGreaterThanOrEqual(DRAIN_MS - 5);
    expect(elapsed).toBeLessThan(DRAIN_MS + 3_000);
    expect(s.exits).toEqual([0]);
    // The handler saw its signal abort and the client its connection reset.
    expect(slow.aborted()).toBe(true);
    const outcome = await inFlight;
    expect(outcome.ok).toBe(false);
    expect(['ECONNRESET', 'ECONNREFUSED', 'EPIPE']).toContain(outcome.ok ? '' : outcome.code);
    expect(databaseReleased(s.dbPath)).toBe(true);
    expect(s.jetstream.links[0]?.closes.map((c) => c.code)).toEqual([1000]);
    const expired = s.log.logs.find((l) => l.event === 'shutdown.drain_expired');
    expect(expired).toMatchObject({ inFlight: 1, unfinishedWriteOperations: 3, drainMs: DRAIN_MS });
    expect(s.log.logs.find((l) => l.event === 'shutdown.completed')?.drained).toBe(false);

    // The in-flight HTTP operation was aborted, but independently committed queued work survives close/reopen/recompose.
    const restarted = await startServer(slow.route, s.dir);
    const recovered = takeDue(restarted.server.db as unknown as Db, pendingHint.dueAt ?? pendingHint.receiptMs, 10);
    expect(recovered.map((hint) => hint.uri)).toEqual([
      'at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.feed.post/3m7testshutdown',
    ]);
    expect(
      restarted.server.db.all<{ id: string; did: string; state: string; attempts: number }>(
        'SELECT id, did, state, attempts FROM operations WHERE id IN (?, ?, ?, ?, ?, ?) ORDER BY id',
        ...operationIds,
      ),
    ).toEqual([
      { id: 'pending-blocked', did: pendingDid, state: 'blocked', attempts: 0 },
      { id: 'pending-cancelled', did: pendingDid, state: 'cancelled', attempts: 0 },
      { id: 'pending-failed', did: pendingDid, state: 'failed', attempts: 0 },
      { id: 'pending-queued', did: pendingDid, state: 'blocked', attempts: 0 },
      { id: 'pending-running', did: pendingDid, state: 'running', attempts: 0 },
      { id: 'pending-succeeded', did: pendingDid, state: 'succeeded', attempts: 0 },
    ]);

    // The production window: 25 s, the default of both the config and the drain.
    expect(PRODUCTION_DRAIN_MS).toBe(25_000);
    expect(DEFAULT_DRAIN_MS).toBe(25_000);
    expect(
      parseNodeConfig(
        { ...testEnv('/srv/atmusic'), ATMUSIC_LISTEN: '127.2.0.1:8888' },
        { fixtureOrigins: true, allowFixturePrefix: true, releaseRoot: '/srv/atmusic' },
      ).drainMs,
    ).toBe(25_000);
    // createShutdown without drainMs arms a 25 000 ms drain timer.
    const delays: number[] = [];
    const recording: HostTimers = {
      ...nodeTimers,
      setTimeout: (callback, delayMs) => {
        delays.push(delayMs);
        return nodeTimers.setTimeout(callback, delayMs === 25_000 ? 0 : delayMs);
      },
    };
    // One request held open, so the drain waits for the timer.
    const held = deferred();
    const bridge = createServer({
      publicOrigin: 'https://music.example.test',
      listen: { host: '127.0.0.1', port: 0 },
      handler: async () => {
        await held.promise;
        return new Response('x');
      },
    });
    await bridge.start();
    const tracker = trackRequests(bridge.server);
    const exits: number[] = [];
    const pending = get(bridge.address?.port ?? 0, '/').catch(() => null);
    while (tracker.active() === 0) await new Promise((r) => setTimeout(r, 2));
    const shutdown = createShutdown({
      server: bridge,
      tracker,
      notifier: { stopping: async () => {}, flush: async () => {} },
      unfinishedWriteOperations: () => 0,
      timers: recording,
      log: captureLog().logger,
      exit: (code) => exits.push(code),
      closeJetstream: () => {},
      stopTimers: async () => {},
      closeServices: async () => {},
      closeDb: () => {},
    });
    try {
      await shutdown.shutdown();
    } finally {
      if (bridge.server.listening) await bridge.close();
    }
    held.resolve();
    await pending;
    expect(delays[0]).toBe(25_000);
    expect(exits).toEqual([0]);
  });

  it('a failed unfinished-write count is logged as null and does not interrupt server, database, or exit shutdown steps', async () => {
    const bridge = createServer({
      publicOrigin: 'https://music.example.test',
      listen: { host: '127.0.0.1', port: 0 },
      handler: async () => new Response('ok'),
    });
    await bridge.start();
    const order: string[] = [];
    const timerHandle = {};
    const timers: HostTimers = {
      setTimeout(callback) {
        queueMicrotask(callback);
        return timerHandle;
      },
      clearTimeout() {},
      setInterval: () => timerHandle,
      clearInterval() {},
    };
    const log = captureLog();
    const shutdown = createShutdown({
      server: {
        ...bridge,
        close: async () => {
          await bridge.close();
          order.push('server-closed');
        },
      },
      tracker: { active: () => 1, idle: () => new Promise<void>(() => {}) },
      notifier: { stopping: async () => {}, flush: async () => {} },
      drainMs: DRAIN_MS,
      unfinishedWriteOperations: () => {
        throw new Error('database count failed');
      },
      timers,
      log: log.logger,
      exit: () => order.push('exit'),
      closeJetstream: () => {},
      stopTimers: async () => {},
      closeServices: async () => {},
      closeDb: () => order.push('database-closed'),
    });
    try {
      await shutdown.shutdown();
    } finally {
      if (bridge.server.listening) await bridge.close();
    }
    expect(order).toEqual(['server-closed', 'database-closed', 'exit']);
    expect(log.logs.find((entry) => entry.event === 'shutdown.drain_expired')).toMatchObject({
      inFlight: 1,
      unfinishedWriteOperations: null,
      drainMs: DRAIN_MS,
    });
  });
});
