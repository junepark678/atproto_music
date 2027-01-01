import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { access, mkdtemp, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { systemClock } from '@atmusic/core/deps';
import { buildScrobbleRecord } from '@atmusic/core/scrobble';
import type { Browser, Page } from '@playwright/test';
import { expect, test, vi } from 'vitest';
import { ENV } from '../live/live-gate.ts';
import {
  browserRequest,
  deadlineTimer,
  type IngestDependencies,
  NODE_INGEST_ENV,
  pollRecordIndex,
  recoverPdsCreate,
  runNodeIngest,
  spec,
} from '../live/node_ingest_check.ts';
import { NODE_ENV, type NodeGateContext, type NodeGateIO, runNodeGate } from '../live/node-live-gate.ts';
import type { OwnedChromiumLaunch, OwnedChromiumStop } from '../live/owned-chromium.ts';
import { OAUTH_ENV } from '../live/workers_oauth_check.ts';
import { createOwnedIngestTestOwner, type OwnedIngestTestOwner } from './owned-ingest-test-owner.ts';

const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TSX = createRequire(resolve(REPO, 'package.json')).resolve('tsx/cli');

const ownedRmHook = vi.hoisted(() => ({
  current: null as null | {
    matches(path: string): boolean;
    before(path: string): Promise<void>;
    track(path: string, operation: Promise<void>): void;
    succeeded(path: string): void;
    failed(path: string, error: unknown): void;
    settled(path: string): void;
  },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      const path = String(args[0]);
      const hook = ownedRmHook.current;
      if (hook === null || !hook.matches(path)) return actual.rm(...args);
      const operation = (async () => {
        try {
          await hook.before(path);
          await actual.rm(...args);
          hook.succeeded(path);
        } catch (error) {
          hook.failed(path, error);
          throw error;
        } finally {
          hook.settled(path);
        }
      })();
      hook.track(path, operation);
      return operation;
    },
  };
});

const DID_A = 'did:plc:abcdefghijklmnopqrstuvwx';
const DID_B = 'did:plc:zyxwvutsrqponmlkjihgfedc';
const URI_A = `at://${DID_A}/org.atproto.music.scrobble/3jzfcijpj2z2a`;
const URI_B = `at://${DID_B}/org.atproto.music.scrobble/3jzfcijpj2z2b`;
const CID_A = 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CID_B = 'bafyreibbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const REV_PRESENT = '3jzfcijpj2z2a';
const REV_ABSENT = '3jzfcijpj2z2b';
const STATUS_URI = URI_B;

function controlledClock(start = 0) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

const INDEXING = { state: 'current', caughtUp: true, lastIndexedAt: null, lagSeconds: null };
const PENDING = { uri: STATUS_URI, state: 'pending', indexing: INDEXING };

test('index polling reports missing coverage when a valid pending answer leaves 0.5 ms', async () => {
  const clock = controlledClock(0.5);
  const getStatus = vi.fn(async () => PENDING);
  await expect(
    pollRecordIndex(STATUS_URI, 0.5, getStatus, clock.now, async () => void clock.advance(0.5)),
  ).rejects.toThrow('was not indexed within 0.0005 s');
  expect(getStatus).toHaveBeenCalledTimes(1);
});

test.each([
  ['a 500', () => Promise.reject(new Error('GET /api/v1/records/status returned 500')), 'returned 500'],
  ['a pending answer', async () => PENDING, 'no valid record status received before the deadline'],
])(
  'index polling does not report missing coverage when %s is the first answer and arrives late',
  async (_label, answer, message) => {
    const clock = controlledClock();
    const getStatus = async () => {
      clock.advance(1.5);
      return answer();
    };
    await expect(pollRecordIndex(STATUS_URI, 1, getStatus, clock.now, async () => undefined)).rejects.toThrow(message);
  },
);

test.each([
  ['missing state', { uri: STATUS_URI }, 'malformed record status'],
  ['another record', { ...PENDING, uri: URI_A }, 'malformed record status'],
  ['non-string state', { ...PENDING, state: ['excluded'] }, 'malformed record status'],
  ['unknown with a revision', { ...PENDING, state: 'unknown', revision: REV_PRESENT }, 'malformed record status'],
  ['negative lag', { ...PENDING, indexing: { ...INDEXING, lagSeconds: -1 } }, 'malformed record status'],
  ['indexed without a revision', { ...PENDING, state: 'indexed', cid: CID_B, revision: '' }, 'malformed record status'],
  ['excluded', { ...PENDING, state: 'excluded', reason: 'invalid_record' }, 'app excluded the record'],
])('index polling fails immediately for a status answer with %s', async (_label, answer, message) => {
  const clock = controlledClock();
  const getStatus = vi.fn(async () => answer);
  await expect(
    pollRecordIndex(STATUS_URI, 100, getStatus, clock.now, async (ms) => void clock.advance(ms)),
  ).rejects.toThrow(message);
  expect(getStatus).toHaveBeenCalledTimes(1);
});

const goodEnv: Record<string, string> = {
  [NODE_ENV.origin]: 'https://music.atproto-music.org',
  [NODE_ENV.prefix]: 'org.atproto.music',
  [NODE_ENV.commit]: '1'.repeat(40),
  [NODE_ENV.bundleSha256]: 'a'.repeat(64),
  [ENV.didA]: DID_A,
  [ENV.pdsA]: 'https://pds-a.music.net',
  [ENV.didB]: DID_B,
  [ENV.pdsB]: 'https://pds-b.music.net',
  [ENV.pdsAImplementation]: 'PDS A',
  [ENV.pdsBImplementation]: 'PDS B',
  [ENV.pdsIndependenceRef]: 'operator evidence ref',
  [ENV.jetstreamCoverageRef]: 'coverage evidence ref',
  [OAUTH_ENV.handleA]: 'alice.music.net',
  [OAUTH_ENV.handleB]: 'bob.music.net',
  [OAUTH_ENV.interactive]: '1',
  [NODE_INGEST_ENV.appPasswordB]: 'pds-b-app-password-test',
};

function makeContext(
  failures: string[] = [],
  cleanup: string[] = [],
  env: Record<string, string> = goodEnv,
): NodeGateContext {
  return {
    env,
    get: (name) => {
      const value = env[name];
      if (!value) throw new Error(`missing ${name}`);
      return value;
    },
    origin: env[NODE_ENV.origin]!,
    lexiconPrefix: env[NODE_ENV.prefix]!,
    log: () => undefined,
    fail: (message) => failures.push(message),
    block: () => undefined,
    cleanup: (message) => cleanup.push(message),
  };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
}

function rootRmProbe(owner: OwnedIngestTestOwner, root: () => string | undefined, mode: 'allow' | 'hold' | 'reject') {
  const started = deferred<void>();
  const settled = deferred<void>();
  const gate = deferred<void>();
  const state: { succeeded: boolean; error?: string; operation?: Promise<void> } = { succeeded: false };
  const control = {
    matches: (path: string) => path === root(),
    async before() {
      started.resolve();
      if (mode === 'hold') await gate.promise;
      if (mode === 'reject') throw new Error('injected owned-root rm failure');
    },
    track(path: string, operation: Promise<void>) {
      state.operation = operation;
      owner.trackOperation(`owned-root rm ${path}`, operation);
    },
    succeeded() {
      state.succeeded = true;
    },
    failed(_path: string, error: unknown) {
      state.error = error instanceof Error ? error.message : String(error);
    },
    settled() {
      settled.resolve();
    },
  };
  owner.assertActive();
  ownedRmHook.current = control;
  owner.deferCleanup(() => {
    gate.resolve();
    if (ownedRmHook.current === control) ownedRmHook.current = null;
  });
  return { started: started.promise, settled: settled.promise, state, release: () => gate.resolve() };
}

function observeBrowser(
  browser: Browser,
  contextRequested: { resolve(): void },
  browserCloseRequested: { resolve(): void },
): Browser {
  return new Proxy(browser, {
    get(target, property, receiver) {
      if (property === 'newContext') {
        return (...args: Parameters<Browser['newContext']>) => {
          contextRequested.resolve();
          return target.newContext(...args);
        };
      }
      if (property === 'close') {
        return (...args: Parameters<Browser['close']>) => {
          browserCloseRequested.resolve();
          return target.close(...args);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

function installStoppedBrowser(
  owner: OwnedIngestTestOwner,
  deps: IngestDependencies,
): {
  launch: () => OwnedChromiumLaunch | undefined;
  contextRequested: Promise<void>;
  browserCloseRequested: Promise<void>;
  readyFulfilled: () => boolean;
  sigstopSucceeded: () => boolean;
  termination: () => OwnedChromiumStop | undefined;
} {
  let launch: OwnedChromiumLaunch | undefined;
  let readyFulfilled = false;
  let sigstopSucceeded = false;
  let termination: OwnedChromiumStop | undefined;
  let terminatePromise: Promise<OwnedChromiumStop> | undefined;
  const contextRequested = deferred<void>();
  const browserCloseRequested = deferred<void>();
  deps.startBrowser = (launchDeadlineAt, cleanupDeadlineAt) => {
    launch = owner.startChromium({ interactive: false, launchDeadlineAt, cleanupDeadlineAt });
    const ready = launch.ready.then(
      (browser) => {
        readyFulfilled = true;
        if (launch?.pid === undefined) throw new Error('owned Chromium PID is missing after ready');
        process.kill(-launch.pid, 'SIGSTOP');
        sigstopSucceeded = true;
        contextRequested.resolve();
        return observeBrowser(browser, contextRequested, browserCloseRequested);
      },
      (error: unknown) => {
        contextRequested.reject(error);
        throw error;
      },
    );
    owner.trackOperation('ready and SIGSTOP witness', ready);
    return {
      ...launch,
      ready,
      terminate() {
        terminatePromise ??= launch!.terminate();
        owner.trackOperation('owned Chromium termination', terminatePromise);
        void terminatePromise.then((status) => {
          termination = status;
        });
        return terminatePromise;
      },
    };
  };
  return {
    launch: () => launch,
    contextRequested: contextRequested.promise,
    browserCloseRequested: browserCloseRequested.promise,
    readyFulfilled: () => readyFulfilled,
    sigstopSucceeded: () => sigstopSucceeded,
    termination: () => termination,
  };
}

function ingestBudget(clockStartedAt: number) {
  const timeoutMs = 3_000;
  const recoveryReserveMs = Math.min(60_000, Math.floor(timeoutMs * 0.2));
  const teardownReserveMs = Math.min(2_000, Math.floor(recoveryReserveMs / 2));
  return {
    launchDeadlineAt: clockStartedAt + timeoutMs - recoveryReserveMs,
    recoveryDeadlineAt: clockStartedAt + timeoutMs - teardownReserveMs,
    deadlineAt: clockStartedAt + timeoutMs,
  };
}

function ioCapture() {
  let stdout = '';
  let stderr = '';
  const io: NodeGateIO = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    writeEvidence: () => undefined,
    now: () => new Date('2026-11-03T00:00:00.000Z'),
  };
  return { io, output: () => ({ stdout, stderr }) };
}

function assertVerifierPairing(body: Awaited<ReturnType<typeof runNodeIngest>>, cleanup: string[]) {
  const entry = {
    schemaVersion: 3,
    runtime: 'node',
    fixtureOnly: false,
    gate: 'ingest',
    result: 'passed',
    commit: goodEnv[NODE_ENV.commit],
    bundleSha256: goodEnv[NODE_ENV.bundleSha256],
    recordedAt: '2026-11-03T00:00:00.000Z',
    testCommand: 'npx tsx scripts/live/node_ingest_check.ts',
    origin: goodEnv[NODE_ENV.origin],
    lexiconPrefix: goodEnv[NODE_ENV.prefix],
    pds: body.pds,
    subjects: body.subjects,
    results: body.results,
    cleanup: cleanup.join('; '),
  };
  const prereq = {
    publicHttpsOrigin: goodEnv[NODE_ENV.origin],
    ownedLexiconPrefix: goodEnv[NODE_ENV.prefix],
    identities: [
      { did: DID_A, pds: goodEnv[ENV.pdsA] },
      { did: DID_B, pds: goodEnv[ENV.pdsB] },
    ],
  };
  const pdsCompat = {
    results: {
      perPds: [
        { endpoint: goodEnv[ENV.pdsA], getRecordExclusion: true },
        {
          endpoint: goodEnv[ENV.pdsB],
          getRecordExclusion:
            ((body.results.deleteReconcile as Array<{ via: string; method: string }> | undefined) ?? []).find(
              (entry) => entry.via === 'pdsB',
            )?.method === 'exclusionProof',
        },
      ],
    },
  };
  const script = [
    'import json, sys',
    "sys.path.insert(0, 'scripts')",
    'import verify_live_evidence as v',
    'data = json.load(sys.stdin)',
    "status, problems = v.node_gate_status('ingest', data['entry'], data['entry']['commit'], data['entry']['bundleSha256'], data['prereq'])",
    "pairing = v.absence_method_problems(data['entry'], data['pdsCompat'], data['prereq'])",
    "print(json.dumps({'status': status, 'problems': problems, 'pairing': pairing}))",
  ].join('\n');
  const output = execFileSync('python3', ['-c', script], {
    cwd: REPO,
    input: JSON.stringify({ entry, prereq, pdsCompat }),
    encoding: 'utf8',
  });
  expect(JSON.parse(output)).toEqual({ status: 'passed', problems: [], pairing: [] });
}

function mockDependencies(
  options: {
    failLocalDelete?: boolean;
    operationStates?: string[];
    losePdsCreateResponse?: boolean;
    loseAppCreateResponse?: boolean;
    pdsReadAbsent?: boolean;
    losePdsDeleteResponse?: boolean;
    loseAppDeleteResponse?: boolean;
    snapshotPdsB?: boolean;
    staleAbsence?: boolean;
    wrongPdsCid?: boolean;
    wrongPdsCreateUri?: boolean;
    mismatchIdentity?: boolean;
    stallStatus?: boolean;
    neverIndexPdsB?: boolean;
    failPdsBStatus?: boolean;
    holdLocalDelete?: boolean;
    malformedAppAck?: boolean;
    wrongProofRecord?: boolean;
    appProofMismatch?: boolean;
    appProofCreatedAt?: 'missing' | 'malformed';
    contextCloseMode?: 'reject' | 'hang';
    browserCloseMode?: 'reject' | 'hang';
  } = {},
) {
  const clock = controlledClock();
  const recordStates = new Map<string, string>();
  let externalUri = URI_B;
  let operationPolls = 0;
  let appCreatePosts = 0;
  let appDeletePosts = 0;
  let pdsDeletePosts = 0;
  let pdsRecord: object | null = null;
  let appRecord: object | null = null;
  const browserCalls = { launched: 0, closed: 0, contextClosed: 0 };
  const browserRequests: Array<{
    path: string;
    method: string;
    body?: unknown;
    csrf?: string;
    extraHeaders?: Record<string, string>;
  }> = [];
  const state = { localDeleteFailed: false };
  function appProofRecord(): object | null {
    if (appRecord === null) return null;
    if (options.appProofMismatch) return { ...appRecord, artist: 'different app payload' };
    if (options.appProofCreatedAt !== undefined) {
      const altered = { ...appRecord } as Record<string, unknown>;
      if (options.appProofCreatedAt === 'missing') delete altered.createdAt;
      else altered.createdAt = 'not-a-date';
      return altered;
    }
    return appRecord;
  }
  let currentUrl = 'about:blank';
  const locator = (label = '') => ({
    fill: vi.fn(async () => undefined),
    click: vi.fn(async () => {
      if (label === 'Sign in') currentUrl = 'https://pds-a.music.net/authorize';
      if (label === 'consent') currentUrl = `${goodEnv[NODE_ENV.origin]!}/feed`;
    }),
    press: vi.fn(async () => undefined),
    waitFor: vi.fn(async () => undefined),
    isVisible: vi.fn(async () => label === 'consent'),
    inputValue: vi.fn(async () => ''),
    first: vi.fn(() => locator(label)),
  });
  const page = {
    close: vi.fn(async () => undefined),
    goto: vi.fn(async (url: string) => {
      currentUrl = url;
    }),
    url: () => currentUrl,
    locator: vi.fn(() => locator()),
    getByRole: vi.fn((_role: string, options?: { name?: string | RegExp }) => {
      const name = options?.name;
      return locator(name === 'Sign in' ? 'Sign in' : name instanceof RegExp ? 'consent' : 'button');
    }),
    waitForURL: vi.fn(async (predicate: (url: URL) => boolean) => {
      if (!predicate(new URL(currentUrl))) currentUrl = `${goodEnv[NODE_ENV.origin]!}/feed`;
    }),
    evaluate: vi.fn(
      async (
        _fn: unknown,
        args: { path: string; method: string; body?: unknown; csrf?: string; extraHeaders?: Record<string, string> },
      ) => {
        const { path, method, body } = args;
        browserRequests.push({ path, method, body, csrf: args.csrf, extraHeaders: args.extraHeaders });
        if (path === '/api/v1/auth/session')
          return { status: 200, json: { did: DID_A, csrfToken: 'csrf-session-value' } };
        if (path === '/api/v1/scrobbles' && method === 'POST') {
          appCreatePosts++;
          const built = buildScrobbleRecord(body, 'org.atproto.music', systemClock);
          appRecord = built.ok ? built.record : null;
          if (options.loseAppCreateResponse && appCreatePosts === 1) throw new Error('response lost after app commit');
          if (options.malformedAppAck && appCreatePosts === 1) return { status: 202, json: { operation: { id: '' } } };
          return { status: 202, json: { operation: { id: 'local-create' } } };
        }
        if (path.endsWith('/local-create')) {
          const state = options.operationStates?.[operationPolls++] ?? 'succeeded';
          return {
            status: 200,
            json: {
              id: 'local-create',
              state,
              ...(state === 'succeeded' ? { uri: URI_A, cid: CID_A } : {}),
              updatedAt: '2026-11-03T00:00:00.000Z',
            },
          };
        }
        if (path.includes('/records/status?')) {
          if (options.stallStatus) return new Promise<never>(() => {});
          const uri = new URL(path, goodEnv[NODE_ENV.origin]).searchParams.get('uri')!;
          if (options.failPdsBStatus && uri === externalUri) return { status: 500, json: null };
          return {
            status: 200,
            json: {
              uri,
              state: options.neverIndexPdsB && uri === externalUri ? 'pending' : (recordStates.get(uri) ?? 'indexed'),
              cid: uri === URI_A ? CID_A : CID_B,
              revision: REV_PRESENT,
              indexing: { state: 'current', caughtUp: true, lastIndexedAt: null, lagSeconds: null },
            },
          };
        }
        if (path.startsWith('/api/v1/scrobbles/') && method === 'DELETE') {
          appDeletePosts++;
          if (options.failLocalDelete) {
            state.localDeleteFailed = true;
            return { status: 503, json: { error: 'temporary failure' } };
          }
          recordStates.set(URI_A, 'absent');
          if (options.loseAppDeleteResponse) throw new Error('app delete response lost after commit');
          return { status: 202, json: { operation: { id: 'local-delete' } } };
        }
        if (path.endsWith('/local-delete')) {
          return {
            status: 200,
            json: {
              id: 'local-delete',
              state: options.holdLocalDelete ? 'running' : 'succeeded',
              updatedAt: '2026-11-03T00:00:00.000Z',
            },
          };
        }
        throw new Error(`unexpected browser request ${method} ${path} with ${JSON.stringify(body)}`);
      },
    ),
  } as unknown as Page;
  const browserContext = {
    newPage: async () => page,
    close: async () => {
      browserCalls.contextClosed++;
      if (options.contextCloseMode === 'reject') throw new Error('context close failed');
      if (options.contextCloseMode === 'hang') return new Promise<void>(() => {});
    },
  };
  const browser = {
    newContext: async () => browserContext,
    close: async () => {
      browserCalls.closed++;
      if (options.browserCloseMode === 'reject') throw new Error('browser close failed');
      if (options.browserCloseMode === 'hang') return new Promise<void>(() => {});
    },
  };
  const deps: IngestDependencies = {
    browser: async () => {
      browserCalls.launched++;
      return browser as unknown as Browser;
    },
    pdsInfo: async (endpoint, implementation) => ({ endpoint, implementation, version: '1.2.3' }),
    httpJson: vi.fn(async (url: string | URL, init?: { body?: unknown }) => {
      const path = new URL(url).pathname;
      if (path.endsWith('com.atproto.server.createSession'))
        return { status: 200, headers: new Headers(), json: { did: DID_B, accessJwt: 'unused-test-jwt' } };
      if (path.endsWith('com.atproto.repo.createRecord')) {
        const request = init?.body as { repo: string; collection: string; rkey: string; record: object };
        externalUri = `at://${request.repo}/${request.collection}/${request.rkey}`;
        pdsRecord = request.record;
        recordStates.set(externalUri, 'indexed');
        if (options.losePdsCreateResponse) throw new Error('socket reset after remote commit');
        return {
          status: 200,
          headers: new Headers(),
          json: {
            uri: options.wrongPdsCreateUri ? `at://${DID_B}/org.atproto.music.scrobble/2zzzzzzzzzzzz` : externalUri,
            cid: CID_B,
            commit: { rev: REV_PRESENT },
          },
        };
      }
      if (path.endsWith('com.atproto.repo.getRecord'))
        if (options.pdsReadAbsent) return { status: 404, headers: new Headers(), json: null };
      if (path.endsWith('com.atproto.repo.getRecord'))
        return {
          status: 200,
          headers: new Headers(),
          json: { uri: externalUri, cid: CID_B, value: pdsRecord },
        };
      if (path.endsWith('com.atproto.repo.deleteRecord')) {
        pdsDeletePosts++;
        recordStates.set(externalUri, 'absent');
        if (options.losePdsDeleteResponse) throw new Error('PDS delete response lost after commit');
        return { status: 200, headers: new Headers(), json: { commit: { rev: REV_ABSENT } } };
      }
      throw new Error(`unexpected PDS request ${path}`);
    }),
    verifyRecordAt: vi.fn(async (did) => ({
      state: 'present' as const,
      cid: did === DID_A ? CID_A : options.wrongPdsCid ? CID_A : CID_B,
      ...(did === DID_A
        ? { record: appProofRecord() }
        : {
            record: options.wrongProofRecord ? { artist: 'different record' } : pdsRecord,
          }),
      rev: REV_PRESENT,
      commitCid: CID_A,
      pds: did === DID_A ? goodEnv[ENV.pdsA]! : goodEnv[ENV.pdsB]!,
    })),
    verifyAbsent: vi.fn(async (did, _collection, _rkey, opts) => {
      if (options.failLocalDelete && did === DID_A) throw new Error('record still present');
      const snapshot = options.snapshotPdsB && did === DID_B;
      return {
        method: snapshot ? ('snapshot' as const) : ('exclusionProof' as const),
        ...(snapshot ? { exclusionProofUnavailable: 'MethodNotImplemented', keysEnumerated: 3 } : {}),
        rev: options.staleAbsence ? REV_PRESENT : REV_ABSENT,
        commitCid: CID_B,
        pds: did === DID_A ? goodEnv[ENV.pdsA]! : goodEnv[ENV.pdsB]!,
        after: opts?.after,
      };
    }),
    now: () => new Date('2026-11-03T00:00:02.000Z'),
    monotonicNow: clock.now,
    sleep: async (ms) => void clock.advance(ms),
    checkIdentityPds: async (did) => {
      if (options.mismatchIdentity && did === DID_B) throw new Error('identity PDS mismatch');
    },
  };
  return { deps, browserCalls, browserRequests, state, deletePosts: () => ({ appDeletePosts, pdsDeletePosts }) };
}

test('missing Jetstream coverage reference blocks before any write or browser launch', async () => {
  const capture = ioCapture();
  const { deps, browserCalls, deletePosts } = mockDependencies();
  const env = { ...goodEnv };
  delete env[ENV.jetstreamCoverageRef];
  const run = vi.fn((context: NodeGateContext) => runNodeIngest(context, deps));
  expect(await runNodeGate({ ...spec, run }, env, capture.io)).toBe(2);
  const evidence = JSON.parse(capture.output().stdout) as { result: string; missing: string[] };
  expect(evidence.result).toBe('blocked');
  expect(evidence.missing.some((item) => item.includes(ENV.jetstreamCoverageRef))).toBe(true);
  expect(run).not.toHaveBeenCalled();
  expect(browserCalls.launched).toBe(0);
  expect(deletePosts()).toEqual({ appDeletePosts: 0, pdsDeletePosts: 0 });
});

test('coverage claim with an unindexed independent write fails with named evidence and cleans up PDS B', async () => {
  const { deps, browserCalls, browserRequests, deletePosts } = mockDependencies({ neverIndexPdsB: true });
  const capture = ioCapture();
  const ingestSpec = { ...spec, run: (context: NodeGateContext) => runNodeIngest(context, deps) };
  const env = { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '5' };

  expect(await runNodeGate(ingestSpec, env, capture.io)).toBe(1);

  const evidence = JSON.parse(capture.output().stdout) as {
    schemaVersion: number;
    result: string;
    subjects: Array<{ did: string; uri: string | null; unresolved?: boolean }>;
    results: { coverageFailure?: Record<string, unknown> };
    cleanup: string;
    failures: string[];
  };
  expect(evidence.schemaVersion).toBe(3);
  expect(evidence.result).toBe('failed');
  expect(evidence.results.coverageFailure).toEqual({
    outcome: 'indexing_unavailable',
    did: DID_B,
    reason: 'not_indexed_before_deadline',
    appCreateCallsForDid: 0,
  });
  expect(evidence.failures).toContain('Node ingest failed during PDS B scrobble indexing');
  const externalSubject = evidence.subjects.find((subject) => subject.did === DID_B);
  expect(externalSubject).toMatchObject({
    uri: expect.stringMatching(new RegExp(`^at://${DID_B}/`)),
    unresolved: false,
  });
  expect(
    browserRequests.filter((request) => request.path === '/api/v1/scrobbles' && request.method === 'POST'),
  ).toHaveLength(1);
  expect(browserCalls.launched).toBe(1);
  expect(deletePosts()).toMatchObject({ appDeletePosts: 1, pdsDeletePosts: 1 });
  expect(evidence.cleanup).toContain(`${externalSubject?.uri} deleted and reconciled absent (pdsB)`);
});

test('an app error while waiting for the independent write is not reported as missing coverage', async () => {
  const { deps } = mockDependencies({ failPdsBStatus: true });
  const capture = ioCapture();
  const ingestSpec = { ...spec, run: (context: NodeGateContext) => runNodeIngest(context, deps) };
  expect(await runNodeGate(ingestSpec, { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '5' }, capture.io)).toBe(1);
  const evidence = JSON.parse(capture.output().stdout) as { failures: string[]; results: Record<string, unknown> };
  expect(evidence.failures).toContain('Node ingest failed during PDS B scrobble indexing');
  expect(evidence.results.coverageFailure).toBeUndefined();
});

test('cleanup sends the PDS B delete while the app A delete operation is still pending', async () => {
  const { deps, deletePosts } = mockDependencies({ failPdsBStatus: true, holdLocalDelete: true });
  const failures: string[] = [];
  const cleanup: string[] = [];
  await runNodeIngest(makeContext(failures, cleanup, { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '5' }), deps);
  expect(deletePosts()).toMatchObject({ appDeletePosts: 1, pdsDeletePosts: 1 });
  expect(failures).toContain('Node ingest failed during PDS B scrobble indexing');
});

test.each([undefined, '', '60'])(
  'harness accepts omitted, empty, or valid optional ingest timeout (%s)',
  async (value) => {
    const { deps } = mockDependencies();
    const env = { ...goodEnv };
    if (value === undefined) delete env[NODE_INGEST_ENV.timeoutSeconds];
    else env[NODE_INGEST_ENV.timeoutSeconds] = value;
    const capture = ioCapture();
    const ingestSpec = { ...spec, run: (context: NodeGateContext) => runNodeIngest(context, deps) };
    expect(await runNodeGate(ingestSpec, env, capture.io)).toBe(0);
    expect((JSON.parse(capture.output().stdout) as { result: string }).result).toBe('passed');
  },
);

test.each(['bad', '0', '-1', '3601'])('invalid ingest timeout %s blocks before invoking the body', async (value) => {
  const run = vi.fn(async () => ({ pds: [], subjects: [], results: {} }));
  const capture = ioCapture();
  expect(await runNodeGate({ ...spec, run }, { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: value }, capture.io)).toBe(
    2,
  );
  expect(run).not.toHaveBeenCalled();
});

test('importing the driver is inert', () => {
  const moduleUrl = pathToFileURL(resolve(REPO, 'scripts/live/node_ingest_check.ts')).href;
  const result = spawnSync(process.execPath, [TSX, '-e', `void import(${JSON.stringify(moduleUrl)})`], {
    cwd: REPO,
    env: { ...process.env, ATMUSIC_LIVE_ORIGIN: '', ATMUSIC_LIVE_EVIDENCE_OUT: '' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('');
});

test('mocked app UI and PDS flow emits verifier-compatible CID and absence fields', async () => {
  const { deps, browserCalls, browserRequests } = mockDependencies({
    operationStates: ['queued', 'running', 'succeeded'],
  });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(failures).toEqual([]);
  expect(result.pds).toHaveLength(2);
  expect(result.subjects).toEqual([
    expect.objectContaining({ did: DID_A, uri: URI_A, unresolved: false }),
    expect.objectContaining({ did: DID_B, uri: expect.stringMatching(/^at:\/\//) }),
  ]);
  expect(result.results.localPublish).toMatchObject({
    cid: CID_A,
    operationCid: CID_A,
    statusCid: CID_A,
    indexedCid: CID_A,
    verifiedCid: CID_A,
    indexedRevision: REV_PRESENT,
    lagMs: 2000,
  });
  expect(result.results.externalPublish).toMatchObject({
    cid: CID_B,
    pdsWriteCid: CID_B,
    statusCid: CID_B,
    indexedCid: CID_B,
    verifiedCid: CID_B,
    indexedRevision: REV_PRESENT,
  });
  expect(result.results.coverageFailure).toBeUndefined();
  expect(result.results.deleteReconcile).toEqual([
    expect.objectContaining({ uri: URI_A, via: 'app', absentVerified: true, method: 'exclusionProof' }),
    expect.objectContaining({ via: 'pdsB', absentVerified: true, method: 'exclusionProof' }),
  ]);
  expect(cleanup).toEqual(
    expect.arrayContaining([
      `${URI_A} deleted and reconciled absent (app)`,
      expect.stringMatching(/deleted and reconciled absent \(pdsB\)$/),
    ]),
  );
  expect(browserCalls).toEqual({ launched: 1, closed: 1, contextClosed: 1 });
  expect(deps.httpJson).toHaveBeenCalledTimes(3);
  expect(deps.httpJson).toHaveBeenCalledWith(
    expect.any(URL),
    expect.objectContaining({
      body: expect.objectContaining({
        identifier: goodEnv[OAUTH_ENV.handleB],
        password: goodEnv[NODE_INGEST_ENV.appPasswordB],
      }),
    }),
  );
  expect(browserRequests).toContainEqual(
    expect.objectContaining({
      path: '/api/v1/scrobbles',
      method: 'POST',
      csrf: 'csrf-session-value',
      extraHeaders: { 'idempotency-key': expect.any(String) },
    }),
  );
  expect(JSON.stringify(result)).not.toContain(goodEnv[NODE_INGEST_ENV.appPasswordB]);
  expect(JSON.stringify(result)).not.toContain('unused-test-jwt');
  assertVerifierPairing(result, cleanup);
});

test.each(['failed', 'cancelled', 'blocked'])(
  'terminal operation state %s fails promptly and retains unresolved intent',
  async (state) => {
    const { deps } = mockDependencies({ operationStates: [state] });
    const failures: string[] = [];
    const cleanup: string[] = [];
    const result = await runNodeIngest(makeContext(failures, cleanup), deps);

    expect(failures).toContain('Node ingest failed during app scrobble operation');
    expect(result.subjects[0]).toMatchObject({ did: DID_A, uri: null, unresolved: true, operationId: 'local-create' });
  },
);

test('committed PDS create with a lost response is recovered by key, verified, conditionally deleted, and still fails', async () => {
  const { deps } = mockDependencies({ losePdsCreateResponse: true });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(failures).toContain('Node ingest failed during PDS B scrobble submission');
  expect(deps.httpJson).toHaveBeenCalledWith(
    expect.any(URL),
    expect.objectContaining({ body: expect.objectContaining({ swapRecord: CID_B }) }),
  );
  expect(result.subjects[1]).toMatchObject({ did: DID_B, unresolved: false });
  expect(cleanup.some((line) => line.includes('deleted and reconciled absent (pdsB)'))).toBe(true);
});

test('PDS create URI mismatch is rejected and cleanup only uses the preallocated key after digest proof', async () => {
  const { deps } = mockDependencies({ wrongPdsCreateUri: true });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(failures).toContain('Node ingest failed during PDS B scrobble submission');
  expect(deps.httpJson).toHaveBeenCalledWith(
    expect.any(URL),
    expect.objectContaining({ body: expect.objectContaining({ swapRecord: CID_B }) }),
  );
  expect(result.subjects[1]).toMatchObject({ did: DID_B, unresolved: false });
});

test('lost app acknowledgement replays the exact idempotency key and payload for cleanup', async () => {
  const { deps, browserRequests } = mockDependencies({ loseAppCreateResponse: true });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(failures).toContain('Node ingest failed during app scrobble submission');
  const posts = browserRequests.filter((request) => request.path === '/api/v1/scrobbles' && request.method === 'POST');
  expect(posts).toHaveLength(2);
  expect(posts[0]?.extraHeaders).toEqual(posts[1]?.extraHeaders);
  expect(posts[0]?.body).toEqual(posts[1]?.body);
  expect(result.subjects[0]).toMatchObject({ did: DID_A, uri: URI_A, unresolved: false });
});

test.each([
  ['normal app publish', {}],
  ['recovered app publish', { loseAppCreateResponse: true }],
] as const)('%s rejects wrong content with a matching CID and never deletes it', async (_label, options) => {
  const { deps, deletePosts } = mockDependencies({ ...options, appProofMismatch: true });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(failures).toContain(
    `Node ingest failed during ${'loseAppCreateResponse' in options ? 'app scrobble submission' : 'app scrobble indexing'}`,
  );
  expect(deps.verifyRecordAt).toHaveBeenCalledWith(
    DID_A,
    'org.atproto.music.scrobble',
    expect.any(String),
    expect.any(Number),
  );
  expect(deletePosts().appDeletePosts).toBe(0);
  expect(result.subjects[0]).toMatchObject({ did: DID_A, uri: URI_A, unresolved: true });
  expect(cleanup.some((line) => line.includes(`${URI_A} LEFT BEHIND`))).toBe(true);
});

test.each([
  ['normal', 'missing', {}],
  ['normal', 'malformed', {}],
  ['recovered', 'missing', { loseAppCreateResponse: true }],
  ['recovered', 'malformed', { loseAppCreateResponse: true }],
] as const)('%s app proof with %s createdAt refuses cleanup', async (_mode, createdAt, options) => {
  const { deps, deletePosts } = mockDependencies({ ...options, appProofCreatedAt: createdAt });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(failures).toContain(
    `Node ingest failed during ${'loseAppCreateResponse' in options ? 'app scrobble submission' : 'app scrobble indexing'}`,
  );
  expect(deletePosts().appDeletePosts).toBe(0);
  expect(result.subjects[0]).toMatchObject({ did: DID_A, uri: URI_A, unresolved: true });
  expect(cleanup.some((line) => line.includes(`${URI_A} LEFT BEHIND`))).toBe(true);
});

test.each([
  ['normal app publish', {}, []],
  ['recovered app publish', { loseAppCreateResponse: true }, ['Node ingest failed during app scrobble submission']],
] as const)('%s verifies the BFF-normalized record and permits cleanup', async (_label, options, expectedFailures) => {
  const { deps, deletePosts } = mockDependencies(options);
  const failures: string[] = [];
  const result = await runNodeIngest(makeContext(failures), deps);

  expect(failures).toEqual(expectedFailures);
  expect(deps.verifyRecordAt).toHaveBeenCalledWith(
    DID_A,
    'org.atproto.music.scrobble',
    expect.any(String),
    expect.any(Number),
  );
  expect(deletePosts().appDeletePosts).toBe(1);
  expect(result.subjects[0]).toMatchObject({ did: DID_A, uri: URI_A, unresolved: false });
});

test('malformed app acknowledgement is recovered through the original idempotency key', async () => {
  const { deps, browserRequests } = mockDependencies({ malformedAppAck: true });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(failures).toContain('Node ingest failed during app scrobble submission');
  const posts = browserRequests.filter((request) => request.path === '/api/v1/scrobbles' && request.method === 'POST');
  expect(posts).toHaveLength(2);
  expect(posts[0]?.extraHeaders).toEqual(posts[1]?.extraHeaders);
  expect(posts[0]?.body).toEqual(posts[1]?.body);
  expect(result.subjects[0]).toMatchObject({ did: DID_A, uri: URI_A, unresolved: false });
});

test('PDS absence after an ambiguous create remains unresolved and is never treated as clean', async () => {
  const { deps } = mockDependencies({ losePdsCreateResponse: true, pdsReadAbsent: true });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(failures).toContain('Node ingest failed during PDS B scrobble submission');
  expect(failures).toContain(
    'PDS B create remains unresolved after an absence observation; a delayed commit is still possible',
  );
  expect(deps.httpJson).not.toHaveBeenCalledWith(
    expect.any(URL),
    expect.objectContaining({ body: expect.objectContaining({ swapRecord: expect.any(String) }) }),
  );
  expect(result.subjects[1]).toMatchObject({ did: DID_B, unresolved: true, uri: expect.stringMatching(/^at:\/\//) });
});

test('PDS delete response loss is reconciled without replaying the conditional delete', async () => {
  const { deps, deletePosts } = mockDependencies({ losePdsDeleteResponse: true });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(failures).toContain('Node ingest failed during PDS B delete reconciliation');
  expect(deletePosts().pdsDeletePosts).toBe(1);
  expect(result.subjects[1]).toMatchObject({ did: DID_B, unresolved: false });
});

test('app delete response loss remains unresolved without submitting a second DELETE', async () => {
  const { deps, deletePosts } = mockDependencies({ loseAppDeleteResponse: true });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(failures).toContain('Node ingest failed during app delete reconciliation');
  expect(deletePosts().appDeletePosts).toBe(1);
  expect(result.subjects[0]).toMatchObject({ did: DID_A, unresolved: true });
});

test('mixed PDS exclusion and snapshot methods remain paired to their own operators', async () => {
  const { deps } = mockDependencies({ snapshotPdsB: true });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(failures).toEqual([]);
  expect((result.results.deleteReconcile as Array<Record<string, unknown>>)[1]).toMatchObject({
    via: 'pdsB',
    method: 'snapshot',
    exclusionProofUnavailable: 'MethodNotImplemented',
    keysEnumerated: 3,
  });
  assertVerifierPairing(result, cleanup);
});

test('stale absence revisions remain unresolved without replaying either delete', async () => {
  const { deps, deletePosts } = mockDependencies({ staleAbsence: true });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(failures.length).toBeGreaterThan(0);
  expect(deletePosts()).toEqual({ appDeletePosts: 1, pdsDeletePosts: 1 });
  expect(result.subjects.every((subject) => subject.unresolved)).toBe(true);
});

test('PDS CID and verified-content mismatches fail acceptance without deleting an unverified record', async () => {
  const mismatch = mockDependencies({ wrongPdsCid: true });
  const failures: string[] = [];
  const mismatchResult = await runNodeIngest(makeContext(failures, []), mismatch.deps);
  expect(failures).toContain('Node ingest failed during PDS B scrobble indexing');
  expect(mismatch.deletePosts()).toMatchObject({ pdsDeletePosts: 0 });
  expect(mismatchResult.subjects[1]).toMatchObject({ did: DID_B, unresolved: true });

  const wrongContent = mockDependencies({ wrongProofRecord: true });
  const contentFailures: string[] = [];
  const contentResult = await runNodeIngest(makeContext(contentFailures, []), wrongContent.deps);
  expect(contentFailures).toContain('Node ingest failed during PDS B scrobble indexing');
  expect(wrongContent.deletePosts()).toMatchObject({ pdsDeletePosts: 0 });
  expect(contentResult.subjects[1]).toMatchObject({ did: DID_B, unresolved: true });
});

test('identity/PDS mismatch blocks before browser launch', async () => {
  const identity = mockDependencies({ mismatchIdentity: true });
  const identityFailures: string[] = [];
  await runNodeIngest(makeContext(identityFailures, []), identity.deps);
  expect(identityFailures).toContain('Node ingest failed during PDS identity checks');
  expect(identity.browserCalls.launched).toBe(0);
});

test('successful recovery spends only the remaining deadline on independent proof', async () => {
  const { deps } = mockDependencies();
  const record = { artist: 'recovery', track: 'bounded' };
  let proofTimeout = Number.POSITIVE_INFINITY;
  deps.httpJson = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return {
      status: 200,
      headers: new Headers(),
      json: { uri: `at://${DID_B}/org.atproto.music.scrobble/3jzfcijpj2z2b`, cid: CID_B, value: record },
    };
  });
  deps.verifyRecordAt = vi.fn(async (_did, _collection, _rkey, timeoutMs) => {
    proofTimeout = timeoutMs ?? Number.POSITIVE_INFINITY;
    return {
      state: 'present' as const,
      cid: CID_B,
      rev: REV_PRESENT,
      commitCid: CID_A,
      pds: goodEnv[ENV.pdsB]!,
      record,
    };
  });
  const deadlineAt = performance.now() + 250;
  const recovered = await recoverPdsCreate(
    deps,
    goodEnv[ENV.pdsB]!,
    DID_B,
    'org.atproto.music.scrobble',
    '3jzfcijpj2z2b',
    record,
    deadlineAt,
  );
  expect(recovered).toMatchObject({ uri: URI_B, cid: CID_B, rev: REV_PRESENT });
  // Keep a 20 ms scheduling tolerance while still detecting a renewed 250 ms budget.
  expect(proofTimeout).toBeLessThan(230);
});

test('stalled browser response and body consumption are bounded by the shared total timeout', async () => {
  const { deps, browserCalls } = mockDependencies({ stallStatus: true });
  const failures: string[] = [];
  const env = { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '1' };
  await runNodeIngest(makeContext(failures, [], env), deps);

  expect(failures).toContain('Node ingest failed during app scrobble indexing');
  expect(browserCalls.closed).toBe(1);
  expect(browserCalls.contextClosed).toBe(1);
});

test('a browser launch resolving after its phase deadline is closed', async () => {
  const { deps, browserCalls } = mockDependencies();
  const startBrowser = deps.browser;
  deps.browser = async (timeoutMs) => {
    await new Promise((resolve) => setTimeout(resolve, 850));
    return startBrowser(timeoutMs);
  };
  const failures: string[] = [];
  await runNodeIngest(makeContext(failures, [], { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '1' }), deps);
  expect(failures).toContain('Node ingest failed during PDS identity checks');
  await vi.waitFor(() => expect(browserCalls.closed).toBe(1), { timeout: 1_000 });
});

test('a forever-pending browser launch is terminated before evidence can return', async () => {
  const { deps } = mockDependencies();
  let fixturePid: number | undefined;
  let fixtureClosed = false;
  deps.browser = (timeoutMs) => {
    const fixture = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fixturePid = fixture.pid;
    return new Promise((_resolve, reject) => {
      const timeout = setTimeout(() => fixture.kill('SIGTERM'), timeoutMs);
      fixture.once('close', () => {
        fixtureClosed = true;
        clearTimeout(timeout);
        reject(new Error('simulated Playwright launch timeout'));
      });
    });
  };
  const failures: string[] = [];
  const cleanup: string[] = [];
  const started = performance.now();
  await runNodeIngest(makeContext(failures, cleanup, { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '1' }), deps);
  const emittedFailures = [...failures];
  const emittedCleanup = [...cleanup];
  await new Promise((resolve) => setTimeout(resolve, 30));

  expect(performance.now() - started).toBeLessThan(1_300);
  expect(fixturePid).toBeDefined();
  expect(fixtureClosed).toBe(true);
  expect(failures).toEqual(emittedFailures);
  expect(cleanup).toEqual(emittedCleanup);
  expect(failures).toContain('Node ingest failed during PDS identity checks');
});

test('Node ingest reaps the actual owned startup process before returning timeout evidence', async () => {
  const owner = createOwnedIngestTestOwner('startup timeout fixture');
  const { deps } = mockDependencies();
  const fixtureDir = await mkdtemp(join(tmpdir(), 'atmusic-ingest-test-'));
  owner.deferCleanup(() => rmSync(fixtureDir, { recursive: true, force: true }));
  const pidFile = join(fixtureDir, 'pid');
  deps.startBrowser = (launchDeadlineAt, cleanupDeadlineAt) =>
    owner.startChromium({
      interactive: false,
      launchDeadlineAt,
      cleanupDeadlineAt,
      executablePath: process.execPath,
      args: () => [
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`,
      ],
    });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const startedAt = performance.now();
  try {
    await runNodeIngest(makeContext(failures, cleanup, { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '1' }), deps);
    const pid = Number(await readFile(pidFile, 'utf8'));
    const emittedFailures = [...failures];
    const emittedCleanup = [...cleanup];

    expect(performance.now() - startedAt).toBeLessThan(1_300);
    expect(() => process.kill(pid, 0)).toThrow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(failures).toEqual(emittedFailures);
    expect(cleanup).toEqual(emittedCleanup);
    expect(failures).toContain('Node ingest failed during PDS identity checks');
  } finally {
    await owner.cleanup();
  }
});

test('controlled completed teardown removes a stopped ready Chromium before the virtual hard deadline', async () => {
  const owner = createOwnedIngestTestOwner('completed ingest teardown');
  const clock = owner.useControlledBudgetClock();
  const budget = ingestBudget(clock.startedAt);
  const { deps } = mockDependencies();
  const stopped = installStoppedBrowser(owner, deps);
  const rmProbe = rootRmProbe(owner, () => stopped.launch()?.root, 'allow');
  const failures: string[] = [];
  const cleanup: string[] = [];
  let ingest: Promise<Awaited<ReturnType<typeof runNodeIngest>>> | undefined;
  try {
    ingest = runNodeIngest(makeContext(failures, cleanup, { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '3' }), deps);
    await stopped.contextRequested;
    await clock.advanceTo(budget.launchDeadlineAt);
    await stopped.browserCloseRequested;
    await clock.advanceTo(budget.recoveryDeadlineAt);
    await rmProbe.started;
    await ingest;
    await rmProbe.settled;
    const launch = stopped.launch()!;
    const status = stopped.termination();
    const evidence = {
      readyFulfilled: stopped.readyFulfilled(),
      sigstopSucceeded: stopped.sigstopSucceeded(),
      status,
      failures,
      cleanup,
      rootExists: existsSync(launch.root),
      rmSucceeded: rmProbe.state.succeeded,
      rmError: rmProbe.state.error,
      virtualNow: clock.now(),
      deadlineAt: budget.deadlineAt,
    };
    expect(stopped.readyFulfilled(), JSON.stringify(evidence)).toBe(true);
    expect(stopped.sigstopSucceeded(), JSON.stringify(evidence)).toBe(true);
    expect(clock.now() - clock.startedAt, JSON.stringify(evidence)).toBeLessThanOrEqual(3_000);
    expect(clock.now(), JSON.stringify(evidence)).toBeLessThan(budget.deadlineAt);
    expect(status, JSON.stringify(evidence)).toEqual({
      processStopped: true,
      connectionSettled: true,
      profileRemoved: true,
    });
    expect(processAlive(launch.pid!), JSON.stringify(evidence)).toBe(false);
    owner.assertGroupGone(launch.pid!);
    await expect(access(launch.root), JSON.stringify(evidence)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(rmProbe.state.succeeded).toBe(true);
    expect(rmProbe.state.error).toBeUndefined();
    expect(failures).not.toContain('owned browser process termination was not confirmed during teardown');
    expect(failures).not.toContain('owned browser temporary profile removal was not confirmed during teardown');
    expect(cleanup).not.toContain(
      'owned browser temporary profile removal was not confirmed; inspect the runner temp directory',
    );
  } finally {
    rmProbe.release();
    await owner.cleanup();
    if (ingest !== undefined) await ingest.catch(() => undefined);
  }
});

test('controlled deadline expiry reports failed rm until the held real removal completes', async () => {
  const owner = createOwnedIngestTestOwner('expired ingest teardown');
  const clock = owner.useControlledBudgetClock();
  const budget = ingestBudget(clock.startedAt);
  const { deps } = mockDependencies();
  const stopped = installStoppedBrowser(owner, deps);
  const rmProbe = rootRmProbe(owner, () => stopped.launch()?.root, 'hold');
  const failures: string[] = [];
  const cleanup: string[] = [];
  let ingest: Promise<Awaited<ReturnType<typeof runNodeIngest>>> | undefined;
  try {
    ingest = runNodeIngest(makeContext(failures, cleanup, { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '3' }), deps);
    await stopped.contextRequested;
    await clock.advanceTo(budget.launchDeadlineAt);
    await stopped.browserCloseRequested;
    await clock.advanceTo(budget.recoveryDeadlineAt);
    await rmProbe.started;
    expect(rmProbe.state.succeeded).toBe(false);
    await clock.advanceTo(budget.deadlineAt);
    await ingest;
    const launch = stopped.launch()!;
    const status = stopped.termination();
    const rootExistsOnReturn = existsSync(launch.root);
    const evidence = {
      readyFulfilled: stopped.readyFulfilled(),
      sigstopSucceeded: stopped.sigstopSucceeded(),
      rmSettled: false,
      rmSucceeded: rmProbe.state.succeeded,
      rmError: rmProbe.state.error,
      status,
      rootExistsOnReturn,
      failures,
      cleanup,
      virtualNow: clock.now(),
      deadlineAt: budget.deadlineAt,
    };
    expect(clock.now(), JSON.stringify(evidence)).toBe(budget.deadlineAt);
    expect(stopped.readyFulfilled(), JSON.stringify(evidence)).toBe(true);
    expect(stopped.sigstopSucceeded(), JSON.stringify(evidence)).toBe(true);
    expect(status, JSON.stringify(evidence)).toEqual({
      processStopped: true,
      connectionSettled: true,
      profileRemoved: false,
    });
    expect(processAlive(launch.pid!), JSON.stringify(evidence)).toBe(false);
    owner.assertGroupGone(launch.pid!);
    expect(rootExistsOnReturn, JSON.stringify(evidence)).toBe(true);
    expect(
      failures.some((failure) => failure.startsWith('Node ingest failed during ')),
      JSON.stringify(evidence),
    ).toBe(true);
    expect(failures).toContain('owned browser temporary profile removal was not confirmed during teardown');
    expect(cleanup).toContain(
      'owned browser temporary profile removal was not confirmed; inspect the runner temp directory',
    );
    expect(failures).not.toContain('owned browser process termination was not confirmed during teardown');

    rmProbe.release();
    await rmProbe.settled;
    expect(rmProbe.state.succeeded).toBe(true);
    expect(rmProbe.state.error).toBeUndefined();
    expect(existsSync(launch.root)).toBe(false);
  } finally {
    rmProbe.release();
    await owner.cleanup();
    if (ingest !== undefined) await ingest.catch(() => undefined);
  }
});

test('a rejected owned-root rm is reported and is not mistaken for successful cleanup', async () => {
  const owner = createOwnedIngestTestOwner('rejected ingest rm');
  const clock = owner.useControlledBudgetClock();
  const budget = ingestBudget(clock.startedAt);
  const { deps } = mockDependencies();
  const stopped = installStoppedBrowser(owner, deps);
  const rmProbe = rootRmProbe(owner, () => stopped.launch()?.root, 'reject');
  const failures: string[] = [];
  const cleanup: string[] = [];
  let ingest: Promise<Awaited<ReturnType<typeof runNodeIngest>>> | undefined;
  try {
    ingest = runNodeIngest(makeContext(failures, cleanup, { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '3' }), deps);
    await stopped.contextRequested;
    await clock.advanceTo(budget.launchDeadlineAt);
    await stopped.browserCloseRequested;
    await clock.advanceTo(budget.recoveryDeadlineAt);
    await rmProbe.started;
    await rmProbe.settled;
    await ingest;
    const launch = stopped.launch()!;
    const status = stopped.termination();
    const evidence = { status, rmSucceeded: rmProbe.state.succeeded, rmError: rmProbe.state.error, failures, cleanup };
    expect(stopped.readyFulfilled(), JSON.stringify(evidence)).toBe(true);
    expect(stopped.sigstopSucceeded(), JSON.stringify(evidence)).toBe(true);
    expect(status, JSON.stringify(evidence)).toMatchObject({
      processStopped: true,
      connectionSettled: true,
      profileRemoved: false,
    });
    expect(rmProbe.state.succeeded).toBe(false);
    expect(rmProbe.state.error).toBe('injected owned-root rm failure');
    expect(existsSync(launch.root)).toBe(true);
    expect(failures).toContain('owned browser temporary profile removal was not confirmed during teardown');
    expect(cleanup).toContain(
      'owned browser temporary profile removal was not confirmed; inspect the runner temp directory',
    );
  } finally {
    rmProbe.release();
    await owner.cleanup();
    if (ingest !== undefined) await ingest.catch(() => undefined);
  }
});

test.each([1_100, 1_500])('browser startup scheduled at %d ms is canceled at the launch deadline', async (launchMs) => {
  const { deps, browserCalls } = mockDependencies();
  const startBrowser = deps.browser;
  let fixtureClosed = false;
  deps.browser = (timeoutMs) => {
    const fixture = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    return new Promise((resolve, reject) => {
      const finishTimer = setTimeout(() => startBrowser(timeoutMs).then(resolve, reject), launchMs);
      const timeout = setTimeout(() => fixture.kill('SIGTERM'), timeoutMs);
      fixture.once('close', () => {
        fixtureClosed = true;
        clearTimeout(finishTimer);
        clearTimeout(timeout);
        reject(new Error('simulated Playwright launch timeout'));
      });
    });
  };
  const failures: string[] = [];
  const cleanup: string[] = [];
  const started = performance.now();
  await runNodeIngest(makeContext(failures, cleanup, { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '1' }), deps);
  const elapsedMs = performance.now() - started;
  const emittedFailures = [...failures];
  const emittedCleanup = [...cleanup];
  await new Promise((resolve) => setTimeout(resolve, launchMs + 20));

  expect(elapsedMs).toBeLessThan(1_100);
  expect(fixtureClosed).toBe(true);
  expect(browserCalls.launched).toBe(0);
  expect(failures).toEqual(emittedFailures);
  expect(cleanup).toEqual(emittedCleanup);
  expect(failures).toContain('Node ingest failed during PDS identity checks');
});

test('a rejected browser launch remains bounded and does not claim a discarded context', async () => {
  const { deps, browserCalls } = mockDependencies();
  deps.browser = async () => {
    throw new Error('launch rejected');
  };
  const failures: string[] = [];
  const cleanup: string[] = [];
  await runNodeIngest(makeContext(failures, cleanup), deps);
  expect(failures).toContain('Node ingest failed during PDS identity checks');
  expect(browserCalls.contextClosed).toBe(0);
  expect(cleanup).not.toContain(
    `${DID_A}: browser context discarded; no sign-out or upstream revocation claim was made`,
  );
});

test.each(['reject', 'hang'] as const)(
  'context close %s leaves actionable evidence within the total deadline',
  async (mode) => {
    const { deps } = mockDependencies({ contextCloseMode: mode });
    const failures: string[] = [];
    const cleanup: string[] = [];
    const started = performance.now();
    await runNodeIngest(makeContext(failures, cleanup, { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '1' }), deps);
    expect(performance.now() - started).toBeLessThan(1_300);
    expect(failures).toContain('browser context close failed during teardown');
    expect(cleanup).toContain(
      `${DID_A}: browser context closure was not confirmed; inspect the runner process and close any remaining session`,
    );
    expect(cleanup).not.toContain(
      `${DID_A}: browser context discarded; no sign-out or upstream revocation claim was made`,
    );
  },
);

test('a late browser with a hanging close cannot extend the absolute ingest deadline', async () => {
  const { deps } = mockDependencies({ browserCloseMode: 'hang' });
  const startBrowser = deps.browser;
  deps.browser = async (timeoutMs) => {
    await new Promise((resolve) => setTimeout(resolve, 850));
    return startBrowser(timeoutMs);
  };
  const failures: string[] = [];
  const cleanup: string[] = [];
  const started = performance.now();
  await runNodeIngest(makeContext(failures, cleanup, { ...goodEnv, [NODE_INGEST_ENV.timeoutSeconds]: '1' }), deps);
  expect(performance.now() - started).toBeLessThan(1_300);
  expect(cleanup).toContain('late browser launch unresolved; inspect the runner process for a browser left open');
});

test('cleanup failure marks the URI left behind and fails the gate', async () => {
  const { deps, state } = mockDependencies({ failLocalDelete: true });
  const failures: string[] = [];
  const cleanup: string[] = [];
  const result = await runNodeIngest(makeContext(failures, cleanup), deps);

  expect(state.localDeleteFailed).toBe(true);
  expect(failures).toContain('Node ingest failed during app delete reconciliation');
  expect(failures).toContain(`delete operation for ${URI_A} is unknown and remains unresolved`);
  expect(cleanup).toContain(
    `${URI_A} LEFT BEHIND: delete outcome is uncertain; reconcile without replaying the mutation`,
  );
  expect(result.subjects).toEqual([
    expect.objectContaining({ did: DID_A, uri: URI_A, unresolved: true }),
    expect.objectContaining({ did: DID_B, uri: expect.stringMatching(/^at:\/\//) }),
  ]);
});

test('deadline timers round fractional milliseconds and refuse to start after expiry', () => {
  const timer = deadlineTimer(performance.now() + 250);
  expect(timer.timeout(200.25)).toBeInstanceOf(AbortSignal);
  expect(() => deadlineTimer(performance.now() - 1).timeout(100)).toThrow('Node ingest deadline exceeded');
});

test('browser request deadline remains active through response body consumption', async () => {
  let aborted = false;
  const fetcher = vi.fn(async (_input: string | URL, init: RequestInit = {}) => {
    const signal = init.signal as AbortSignal;
    return {
      status: 200,
      text: () =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true },
          );
        }),
    } as Response;
  });
  vi.stubGlobal('fetch', fetcher);
  const page = {
    evaluate: async (fn: unknown, args: unknown) => (fn as (value: unknown) => Promise<unknown>)(args),
  } as unknown as Page;
  await expect(browserRequest(page, '/api/v1/slow', 'GET', undefined, undefined, {}, 10)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledOnce();
  expect(aborted).toBe(true);
  vi.unstubAllGlobals();
});
