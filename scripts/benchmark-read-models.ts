// Read-model benchmark runner (W6-02; ported to the Node host by N4-03:
// ADR 0005 §15.1, §15.3). It supersedes scripts/benchmark_read_models.py,
// whose Rust numbers stay in the docs as history.
//
// Usage:
//   npx tsx scripts/benchmark-read-models.ts [--paced] [--require-visible-profile] [--out <report.json>] [--no-docs]
//   npx tsx scripts/benchmark-read-models.ts --render <report.json>
//
// 1. Runs `vitest run --config vitest.bench.config.ts` in worker/: the suite
//    worker/test/bench/read-models.bench.test.ts seeds node:sqlite through the
//    production verify + apply path, measures synchronous module time (p50 and
//    p95 of repeated calls), the query plan of every page and statistics
//    statement, and HTTP latency through the production Node composition,
//    then validates its report against BENCH_REPORT_SCHEMA (handed to it with
//    vitest `provide`, worker/vitest.bench.config.ts) and writes it to
//    `ATMUSIC_BENCH_OUT` (default work/bench/read-models.json).
//    node:sqlite has no rows-read counter, so the ADR 0004 §15 Q10 rows-read
//    budgets are re-derived as EXPLAIN QUERY PLAN assertions on SQLite 3.54.1
//    (ADR 0005 §15.3); timings are reported, and only the HTTP p95 target is
//    a verdict.
//    `--paced` spaces the HTTP requests 100 ms apart (10 requests/s: a 30 s
//    warmup of 300 requests, then 600 measured requests over 60 s), as M6.2.3
//    specifies. Without it (the repository gate) the same requests run back
//    to back and nothing sleeps.
// 2. Re-validates the report and writes docs/benchmarks/read_models.md and
//    docs/benchmarks/stats.md from it (unless --no-docs), also when the run
//    failed, so a failure is documented; exits 0 only when vitest passed,
//    every named test of the suite passed (vitest JSON reporter) and the
//    report's verdict is passed.
//    `--render` only re-renders the docs from an existing report.
//
// Never contacts anything: the suite runs in-process on the loopback address.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_REPORT_PATH = join(REPO_ROOT, 'work', 'bench', 'read-models.json');
export const READ_MODELS_DOC = join(REPO_ROOT, 'docs', 'benchmarks', 'read_models.md');
export const STATS_DOC = join(REPO_ROOT, 'docs', 'benchmarks', 'stats.md');
export const REPORT_SCHEMA_ID = 'atmusic/read-models-benchmark@3';
/** The interval of `--paced` runs: 10 requests per second. */
export const PACED_INTERVAL_MS = 100;
/** Plan baselines: official Node 26.12.1 and the owner's system-SQLite build.
 * Node is pinned in .nvmrc; SQLite is build-dependent. Every run must still
 * pass the exact EXPLAIN assertions and record its actual engine version.
 */
export const SUPPORTED_PLAN_SQLITE = ['3.54.0', '3.54.1'] as const;
export const PINNED_SQLITE = process.versions.sqlite;

export const BENCH_TEST_FILE = 'worker/test/bench/read-models.bench.test.ts';

/** The W6-02 titles the Node port kept (docs/verification/node-port-inventory.json). */
const KEPT_TESTS: readonly string[] = [
  'stats cache hit within ADR Q10 probe budget and equals uncached result',
  'benchmark JSON is produced and schema-valid',
  'seeded generator yields exactly 100,000 valid active rows with the documented per-user distribution',
  '600 measured requests with zero errors report p95 and check it against the target',
];

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type NodeWaveManifest = Array<{ packages: Array<{ tests: string[] }> }>;

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: JsonValue): value is string {
  return typeof value === 'string';
}

/** Parse the fields this runner consumes from docs/planning/node-waves.json. */
function parseNodeWaveManifest(value: JsonValue): NodeWaveManifest | null {
  if (!Array.isArray(value)) return null;
  const waves: NodeWaveManifest = [];
  for (const wave of value) {
    if (!isRecord(wave) || !Array.isArray(wave.packages)) return null;
    const packages: NodeWaveManifest[number]['packages'] = [];
    for (const pkg of wave.packages) {
      if (!isRecord(pkg) || !Array.isArray(pkg.tests) || !pkg.tests.every(isString)) return null;
      packages.push({ tests: pkg.tests });
    }
    waves.push({ packages });
  }
  return waves;
}

const INVALID_NODE_WAVE_MANIFEST = '<invalid node-waves manifest>';

/** The titles docs/planning/node-waves.json declares for the suite file. */
export function nodeWaveTests(input?: JsonValue): string[] {
  let manifest: NodeWaveManifest | null;
  try {
    const value =
      input ?? (JSON.parse(readFileSync(join(REPO_ROOT, 'docs', 'planning', 'node-waves.json'), 'utf8')) as JsonValue);
    manifest = parseNodeWaveManifest(value);
  } catch {
    return [INVALID_NODE_WAVE_MANIFEST];
  }
  if (manifest === null) return [INVALID_NODE_WAVE_MANIFEST];
  return manifest.flatMap((wave) =>
    wave.packages.flatMap((pkg) =>
      pkg.tests.flatMap((id) => (id.startsWith(`${BENCH_TEST_FILE} › `) ? [id.slice(BENCH_TEST_FILE.length + 3)] : [])),
    ),
  );
}

/** The suite's named tests: the kept W6-02 titles and those node-waves.json declares (N4-03). */
export function namedTests(): string[] {
  return [...KEPT_TESTS, ...nodeWaveTests()];
}

// ---------------------------------------------------------------------------
// Report schema

const int = { type: 'integer', minimum: 0 } as const;
const num = { type: 'number', minimum: 0 } as const;
const str = { type: 'string', minLength: 1 } as const;
const nullableStr = { type: ['string', 'null'] } as const;
const counts = { type: 'array', items: { type: 'integer', minimum: 1 } } as const;
const plan = { type: 'array', minItems: 1, items: str } as const;
const WINDOWS = ['all', '7d', '30d', '365d'] as const;

/** Nearest-rank p50 and p95 of `runs` timed calls (ms). */
const percentiles = {
  type: 'object',
  additionalProperties: false,
  required: ['runs', 'p50Ms', 'p95Ms'],
  properties: { runs: { type: 'integer', minimum: 1 }, p50Ms: num, p95Ms: num },
} as const;

const timing = {
  type: 'object',
  additionalProperties: false,
  required: ['statements', 'coldMs', 'runs', 'p50Ms', 'p95Ms'],
  properties: { statements: int, coldMs: num, ...percentiles.properties },
} as const;

export const BENCH_REPORT_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://atmusic.invalid/schemas/read-models-benchmark-3.json',
  type: 'object',
  additionalProperties: false,
  required: [
    'schema',
    'generatedBy',
    'frozenClock',
    'environment',
    'limit',
    'plans',
    'dataset',
    'scales',
    'reads',
    'stats',
    'worstCases',
    'timings',
    'http',
    'followUps',
    'passed',
  ],
  properties: {
    schema: { const: REPORT_SCHEMA_ID },
    generatedBy: { const: 'worker/test/bench/read-models.bench.test.ts' },
    frozenClock: { const: '2026-01-15T12:00:00Z' },
    environment: {
      type: 'object',
      additionalProperties: false,
      required: [
        'runner',
        'node',
        'sqlite',
        'platform',
        'arch',
        'osRelease',
        'cpuModel',
        'logicalCpus',
        'totalMemoryBytes',
        'cgroupCpuMax',
        'cgroupMemoryMax',
        'ownCgroupCpuMax',
        'ownCgroupMemoryMax',
        'cgroupSwapMax',
        'cpuAffinity',
        'commit',
        'bundleSha256',
        'command',
        'timerIntegerMs',
      ],
      properties: {
        runner: str,
        node: { type: 'string', pattern: '^v[0-9]+\\.[0-9]+\\.[0-9]+' },
        sqlite: { type: 'string', pattern: '^[0-9]+\\.[0-9]+\\.[0-9]+$' },
        platform: str,
        arch: str,
        osRelease: str,
        cpuModel: str,
        logicalCpus: { type: 'integer', minimum: 1 },
        totalMemoryBytes: { type: 'integer', minimum: 1 },
        cgroupCpuMax: nullableStr,
        cgroupMemoryMax: nullableStr,
        ownCgroupCpuMax: nullableStr,
        ownCgroupMemoryMax: nullableStr,
        cgroupSwapMax: nullableStr,
        cpuAffinity: str,
        commit: { type: 'string', pattern: '^[0-9a-f]{40}$' },
        bundleSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        command: str,
        timerIntegerMs: { type: 'boolean' },
      },
    },
    limit: { const: 20 },
    plans: {
      type: 'object',
      additionalProperties: false,
      required: [
        'source',
        'sqlite',
        'history',
        'global',
        'following',
        'stats',
        'statsProbesAll',
        'statsProbesWindowed',
      ],
      properties: {
        source: { const: 'ADR 0005 §15.3 (ADR 0004 §15 Q10 re-derived as query plans)' },
        sqlite: { enum: SUPPORTED_PLAN_SQLITE },
        history: {
          const:
            "SEARCH scrobbles_owner_time (did=?), no SCAN, no temporary B-tree; a deep page's search is bounded by (listened_at,uri)<(?,?) and seeks from the cursor's last row; delete visibility SEARCHes operations_record_target or operations_scrobble_delete_target by record",
        },
        global: {
          const:
            "scrobbles_global_time in order, no SCAN, no temporary B-tree; a deep page's search is bounded by (listened_at,uri)<(?,?) and seeks from the cursor's last row; delete visibility SEARCHes operations_record_target or operations_scrobble_delete_target by record",
        },
        following: {
          const:
            "SEARCH scrobbles_owner_time per followee and follows_actor_subject, no SCAN; a deep page's search is bounded by (listened_at,uri)<(?,?) and seeks from the cursor's last row; delete visibility SEARCHes operations_record_target or operations_scrobble_delete_target by record",
        },
        stats: {
          const:
            'every scrobbles statement SEARCHes scrobbles_owner_time or scrobbles_stats by DID, no SCAN; in a 7d, 30d or 365d window every scrobbles SEARCH is bounded by did=? AND listened_at>? AND listened_at<?; delete visibility SEARCHes operations_record_target or operations_scrobble_delete_target by record',
        },
        statsProbesAll: { const: 3 },
        statsProbesWindowed: { const: 4 },
      },
    },
    dataset: {
      type: 'object',
      additionalProperties: false,
      required: [
        'seed',
        'users',
        'rowsPerUser',
        'rows',
        'activeUsers',
        'verifiedCommits',
        'chunks',
        'maxChunkEntries',
        'excluded',
        'digest',
        'distribution',
        'seedMs',
      ],
      properties: {
        seed: { const: 7 },
        users: { const: 100 },
        rowsPerUser: { const: 1000 },
        rows: { const: 100000 },
        activeUsers: { const: 100 },
        verifiedCommits: { const: 100 },
        chunks: { type: 'integer', minimum: 100 },
        maxChunkEntries: { type: 'integer', minimum: 1, maximum: 2000 },
        excluded: { const: 0 },
        digest: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        distribution: {
          type: 'object',
          additionalProperties: false,
          required: [
            'artistsPerUser',
            'rowsPerArtist',
            'tracksPerUser',
            'rowsPerTrack',
            'albumsPerUser',
            'rowsPerAlbum',
            'spacingSeconds',
            'durationSeconds',
          ],
          properties: {
            artistsPerUser: { const: 100 },
            rowsPerArtist: { const: 10 },
            tracksPerUser: { const: 500 },
            rowsPerTrack: { const: 2 },
            albumsPerUser: { const: 50 },
            rowsPerAlbum: { const: 20 },
            spacingSeconds: { const: 60 },
            durationSeconds: {
              type: 'object',
              additionalProperties: false,
              required: ['min', 'max'],
              properties: { min: int, max: int },
            },
          },
        },
        seedMs: num,
      },
    },
    scales: {
      type: 'array',
      minItems: 4,
      maxItems: 4,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['scrobbles', 'did', 'curve', 'chunks', 'written', 'seedMs'],
        properties: {
          scrobbles: { enum: [1000, 10000, 50000, 100000] },
          did: str,
          curve: { enum: ['secp256k1', 'p256'] },
          chunks: { type: 'integer', minimum: 1 },
          written: int,
          seedMs: num,
        },
      },
    },
    reads: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'name',
          'kind',
          'scale',
          'page',
          'depth',
          'rowsReturned',
          'statements',
          'coldMs',
          'runs',
          'p50Ms',
          'p95Ms',
          'plan',
          'indexes',
          'planIndexed',
          'seekFromLast',
        ],
        properties: {
          name: str,
          kind: { enum: ['history', 'global', 'following'] },
          scale: { type: ['integer', 'null'] },
          page: { enum: ['first', 'deep'] },
          depth: int,
          rowsReturned: int,
          statements: int,
          coldMs: num,
          ...percentiles.properties,
          plan,
          indexes: { type: 'array', items: str },
          planIndexed: { type: 'boolean' },
          seekFromLast: { type: ['boolean', 'null'] },
        },
      },
    },
    stats: {
      type: 'array',
      minItems: 16,
      maxItems: 16,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'scale',
          'window',
          'windowRows',
          'expected',
          'observed',
          'uncached',
          'cached',
          'afterVersionBump',
          'equalsUncached',
          'withinBudget',
        ],
        properties: {
          scale: { enum: [1000, 10000, 50000, 100000] },
          window: { enum: WINDOWS },
          windowRows: int,
          expected: {
            type: 'object',
            additionalProperties: false,
            required: [
              'windowRows',
              'artistGroups',
              'trackGroups',
              'albumGroups',
              'topArtistCounts',
              'topTrackCounts',
              'topAlbumCounts',
            ],
            properties: {
              windowRows: int,
              artistGroups: int,
              trackGroups: int,
              albumGroups: int,
              topArtistCounts: counts,
              topTrackCounts: counts,
              topAlbumCounts: counts,
            },
          },
          observed: {
            type: 'object',
            additionalProperties: false,
            required: [
              'windowRows',
              'totalScrobbles',
              'distinctArtists',
              'distinctTracks',
              'topArtistCounts',
              'topTrackCounts',
              'topAlbumCounts',
            ],
            properties: {
              windowRows: int,
              totalScrobbles: int,
              distinctArtists: int,
              distinctTracks: int,
              topArtistCounts: counts,
              topTrackCounts: counts,
              topAlbumCounts: counts,
            },
          },
          uncached: {
            ...timing,
            required: [...timing.required, 'scrobblesPlans', 'plansIndexed'],
            properties: {
              ...timing.properties,
              scrobblesPlans: { type: 'array', minItems: 1, items: plan },
              plansIndexed: { type: 'boolean' },
            },
          },
          cached: {
            type: 'object',
            additionalProperties: false,
            required: [
              'probes',
              'probeKinds',
              'probesIndexed',
              'probeBudget',
              'withinProbeBudget',
              'runs',
              'p50Ms',
              'p95Ms',
            ],
            properties: {
              probes: { type: 'integer', minimum: 1 },
              probeKinds: {
                type: 'array',
                minItems: 1,
                items: { enum: ['users', 'cache', 'exists', 'other'] },
              },
              probesIndexed: { type: 'boolean' },
              probeBudget: { enum: [3, 4] },
              withinProbeBudget: { type: 'boolean' },
              ...percentiles.properties,
            },
          },
          afterVersionBump: {
            type: 'object',
            additionalProperties: false,
            required: ['cache', 'equalsUncached'],
            properties: { cache: { enum: ['hit', 'miss', null] }, equalsUncached: { type: 'boolean' } },
          },
          equalsUncached: { type: 'boolean' },
          withinBudget: { type: 'boolean' },
        },
      },
    },
    worstCases: {
      type: 'array',
      minItems: 3,
      maxItems: 3,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'scenario',
          'name',
          'kind',
          'scale',
          'page',
          'depth',
          'rowsReturned',
          'statements',
          'coldMs',
          'runs',
          'p50Ms',
          'p95Ms',
          'plan',
          'denseP50Ms',
          'asserted',
        ],
        properties: {
          id: {
            enum: ['following-sparse-followees-first', 'following-sparse-followees-deep', 'global-hidden-newest-first'],
          },
          scenario: str,
          name: str,
          kind: { enum: ['global', 'following'] },
          scale: { type: 'null' },
          page: { enum: ['first', 'deep'] },
          depth: int,
          rowsReturned: int,
          statements: int,
          coldMs: num,
          ...percentiles.properties,
          plan,
          denseP50Ms: num,
          asserted: { const: false },
        },
      },
    },
    timings: {
      type: 'object',
      additionalProperties: false,
      required: ['history', 'feed', 'stats', 'statsCached'],
      properties: { history: percentiles, feed: percentiles, stats: percentiles, statsCached: percentiles },
    },
    http: {
      type: 'object',
      additionalProperties: false,
      required: [
        'endpoints',
        'warmupRequests',
        'measuredRequests',
        'warmupErrors',
        'errors',
        'paced',
        'intervalMs',
        'elapsedMs',
        'meanMs',
        'p50Ms',
        'p95Ms',
        'p95Rank',
        'p99Ms',
        'maxMs',
        'targetMs',
        'passed',
        'routes',
      ],
      properties: {
        endpoints: { type: 'array', minItems: 2, items: str },
        warmupRequests: { const: 300 },
        measuredRequests: { const: 600 },
        warmupErrors: int,
        errors: int,
        paced: { type: 'boolean' },
        intervalMs: int,
        elapsedMs: num,
        meanMs: num,
        p50Ms: num,
        p95Ms: num,
        p95Rank: { const: 570 },
        p99Ms: num,
        maxMs: num,
        targetMs: { const: 300 },
        passed: { type: 'boolean' },
        routes: {
          type: 'object',
          additionalProperties: false,
          required: ['history', 'feed'],
          properties: {
            history: {
              type: 'object',
              additionalProperties: false,
              required: ['requests', 'errors', 'p95Ms'],
              properties: { requests: int, errors: int, p95Ms: num },
            },
            feed: {
              type: 'object',
              additionalProperties: false,
              required: ['requests', 'errors', 'p95Ms'],
              properties: { requests: int, errors: int, p95Ms: num },
            },
          },
        },
      },
    },
    followUps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'summary', 'measured', 'threshold'],
        properties: { id: str, summary: str, measured: num, threshold: num },
      },
    },
    passed: { type: 'boolean' },
  },
} as const;

// ---------------------------------------------------------------------------
// Report types (the shape the schema above admits)

export interface Percentiles {
  runs: number;
  p50Ms: number;
  p95Ms: number;
}

export interface ReadMeasurement extends Percentiles {
  name: string;
  kind: 'history' | 'global' | 'following';
  scale: number | null;
  page: 'first' | 'deep';
  depth: number;
  rowsReturned: number;
  /** Every statement of the call (page statement plus indexing truth). */
  statements: number;
  coldMs: number;
  /** EXPLAIN QUERY PLAN of the page statement. */
  plan: string[];
  /** Indexes the plan names. */
  indexes: string[];
  planIndexed: boolean;
  /** Deep pages: whether the index seek starts at the cursor's last row (EXPLAIN bytecode); null on a first page. */
  seekFromLast: boolean | null;
}

interface WindowCounts {
  topArtistCounts: number[];
  topTrackCounts: number[];
  topAlbumCounts: number[];
}

export interface StatsMeasurement {
  scale: number;
  window: (typeof WINDOWS)[number];
  windowRows: number;
  expected: WindowCounts & { windowRows: number; artistGroups: number; trackGroups: number; albumGroups: number };
  observed: WindowCounts & {
    windowRows: number;
    totalScrobbles: number;
    distinctArtists: number;
    distinctTracks: number;
  };
  uncached: Percentiles & {
    statements: number;
    coldMs: number;
    /** EXPLAIN QUERY PLAN of every statement of the miss that reads scrobbles. */
    scrobblesPlans: string[][];
    plansIndexed: boolean;
  };
  cached: Percentiles & {
    probes: number;
    probeKinds: string[];
    probesIndexed: boolean;
    probeBudget: number;
    withinProbeBudget: boolean;
  };
  afterVersionBump: { cache: 'hit' | 'miss' | null; equalsUncached: boolean };
  equalsUncached: boolean;
  withinBudget: boolean;
}

export interface WorstCase extends Percentiles {
  id: 'following-sparse-followees-first' | 'following-sparse-followees-deep' | 'global-hidden-newest-first';
  scenario: string;
  name: string;
  kind: 'global' | 'following';
  scale: null;
  page: 'first' | 'deep';
  depth: number;
  rowsReturned: number;
  statements: number;
  coldMs: number;
  plan: string[];
  /** p50 of the same kind of read, first page, on the dense scale set (for comparison only). */
  denseP50Ms: number;
  asserted: false;
}

export interface BenchReport {
  schema: typeof REPORT_SCHEMA_ID;
  generatedBy: string;
  frozenClock: string;
  environment: {
    runner: string;
    node: string;
    sqlite: string;
    platform: string;
    arch: string;
    osRelease: string;
    cpuModel: string;
    logicalCpus: number;
    totalMemoryBytes: number;
    cgroupCpuMax: string | null;
    cgroupMemoryMax: string | null;
    ownCgroupCpuMax: string | null;
    ownCgroupMemoryMax: string | null;
    cgroupSwapMax: string | null;
    cpuAffinity: string;
    commit: string;
    bundleSha256: string;
    command: string;
    timerIntegerMs: boolean;
  };
  limit: number;
  plans: {
    source: string;
    sqlite: string;
    history: string;
    global: string;
    following: string;
    stats: string;
    statsProbesAll: number;
    statsProbesWindowed: number;
  };
  dataset: {
    seed: number;
    users: number;
    rowsPerUser: number;
    rows: number;
    activeUsers: number;
    verifiedCommits: number;
    chunks: number;
    maxChunkEntries: number;
    excluded: number;
    digest: string;
    distribution: {
      artistsPerUser: number;
      rowsPerArtist: number;
      tracksPerUser: number;
      rowsPerTrack: number;
      albumsPerUser: number;
      rowsPerAlbum: number;
      spacingSeconds: number;
      durationSeconds: { min: number; max: number };
    };
    seedMs: number;
  };
  scales: Array<{
    scrobbles: number;
    did: string;
    curve: 'secp256k1' | 'p256';
    chunks: number;
    written: number;
    seedMs: number;
  }>;
  reads: ReadMeasurement[];
  stats: StatsMeasurement[];
  worstCases: WorstCase[];
  timings: { history: Percentiles; feed: Percentiles; stats: Percentiles; statsCached: Percentiles };
  http: {
    endpoints: string[];
    warmupRequests: number;
    measuredRequests: number;
    warmupErrors: number;
    errors: number;
    paced: boolean;
    intervalMs: number;
    elapsedMs: number;
    meanMs: number;
    p50Ms: number;
    p95Ms: number;
    p95Rank: number;
    p99Ms: number;
    maxMs: number;
    targetMs: number;
    passed: boolean;
    routes: {
      history: { requests: number; errors: number; p95Ms: number };
      feed: { requests: number; errors: number; p95Ms: number };
    };
  };
  followUps: Array<{ id: string; summary: string; measured: number; threshold: number }>;
  passed: boolean;
}

/** AJV errors for `value` against BENCH_REPORT_SCHEMA; empty when valid. */
export function reportErrors(value: unknown): string[] {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  const validate = ajv.compile(BENCH_REPORT_SCHEMA);
  if (validate(value)) {
    const report = value as BenchReport;
    return report.plans.sqlite === report.environment.sqlite
      ? []
      : ['/plans/sqlite must equal the measured /environment/sqlite'];
  }
  return (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`);
}

type FileRead = (path: string) => string | null | undefined;

/** Read the tightest finite v2 CPU and memory limits in the visible cgroup hierarchy. */
export function effectiveCgroupLimits(readFile: FileRead): {
  cgroupCpuMax: string | null;
  cgroupMemoryMax: string | null;
} {
  const membership = readFile('/proc/self/cgroup');
  const mountInfo = readFile('/proc/self/mountinfo');
  const line = membership?.split(/\r?\n/).find((entry) => entry.startsWith('0::'));
  if (line === undefined || mountInfo === undefined || mountInfo === null)
    return { cgroupCpuMax: null, cgroupMemoryMax: null };
  const relativePath = line.slice(3).trim();
  if (!relativePath.startsWith('/') || relativePath.split('/').includes('..'))
    return { cgroupCpuMax: null, cgroupMemoryMax: null };
  const mounts = mountInfo.split(/\r?\n/).flatMap((entry) => {
    const [before, after] = entry.split(' - ');
    if (before === undefined || after === undefined || after.split(/\s+/)[0] !== 'cgroup2') return [];
    const fields = before.split(/\s+/);
    const decodeMountField = (value: string) =>
      value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
    return [{ root: decodeMountField(fields[3] ?? ''), point: decodeMountField(fields[4] ?? '') }];
  });
  const matching = mounts.filter(
    ({ root }) => root === '/' || relativePath === root || relativePath.startsWith(`${root.replace(/\/$/, '')}/`),
  );
  if (matching.length !== 1 || matching[0]?.root !== '/') return { cgroupCpuMax: null, cgroupMemoryMax: null };
  const current = resolve(matching[0].point, `.${relativePath}`);
  if (current !== matching[0].point && !current.startsWith(`${matching[0].point}/`))
    return { cgroupCpuMax: null, cgroupMemoryMax: null };

  const cpuLimits: Array<{ raw: string; quota: number }> = [];
  const memoryLimits: Array<{ raw: string; bytes: number }> = [];
  for (let directory = current; ; directory = dirname(directory)) {
    const cpuFile = readFile(join(directory, 'cpu.max'));
    const memoryFile = readFile(join(directory, 'memory.max'));
    if (cpuFile === undefined && memoryFile === undefined && directory === matching[0].point) break;
    if (cpuFile === undefined || memoryFile === undefined || cpuFile === null || memoryFile === null)
      return { cgroupCpuMax: null, cgroupMemoryMax: null };
    const cpuRaw = cpuFile.trim();
    const memoryRaw = memoryFile.trim();

    const cpuParts = cpuRaw.split(/\s+/);
    if (cpuParts.length !== 2) return { cgroupCpuMax: null, cgroupMemoryMax: null };
    const period = Number(cpuParts[1]);
    if (!Number.isSafeInteger(period) || period <= 0) return { cgroupCpuMax: null, cgroupMemoryMax: null };
    if (cpuParts[0] !== 'max') {
      const quota = Number(cpuParts[0]);
      if (!Number.isSafeInteger(quota) || quota <= 0) return { cgroupCpuMax: null, cgroupMemoryMax: null };
      cpuLimits.push({ raw: cpuRaw, quota: quota / period });
    }

    if (memoryRaw !== 'max') {
      const bytes = Number(memoryRaw);
      if (!Number.isSafeInteger(bytes) || bytes <= 0) return { cgroupCpuMax: null, cgroupMemoryMax: null };
      memoryLimits.push({ raw: memoryRaw, bytes });
    }

    if (directory === matching[0].point) break;
    const parent = dirname(directory);
    if (parent !== matching[0].point && !parent.startsWith(`${matching[0].point}/`))
      return { cgroupCpuMax: null, cgroupMemoryMax: null };
  }

  return {
    cgroupCpuMax: cpuLimits.sort((a, b) => a.quota - b.quota)[0]?.raw ?? null,
    cgroupMemoryMax: memoryLimits.sort((a, b) => a.bytes - b.bytes)[0]?.raw ?? null,
  };
}

/** The host facts the report's environment records (besides node, sqlite and the timer resolution). */
export function hostFacts(readFile: FileRead): {
  platform: string;
  arch: string;
  osRelease: string;
  cpuModel: string;
  logicalCpus: number;
  totalMemoryBytes: number;
  cgroupCpuMax: string | null;
  cgroupMemoryMax: string | null;
  ownCgroupCpuMax: string | null;
  ownCgroupMemoryMax: string | null;
  cgroupSwapMax: string | null;
  cpuAffinity: string;
} {
  const read = (path: string): string | null | undefined => {
    try {
      return readFile(path);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
    }
  };
  const membership = read('/proc/self/cgroup')
    ?.split(/\r?\n/)
    .find((entry) => entry.startsWith('0::'));
  const cgroupPath = membership?.slice(3).trim();
  const mounts = read('/proc/self/mountinfo')
    ?.split(/\r?\n/)
    .flatMap((entry) => {
      const [before, after] = entry.split(' - ');
      if (before === undefined || after === undefined || after.split(/\s+/)[0] !== 'cgroup2') return [];
      const fields = before.split(/\s+/);
      const decodeMountField = (value: string) =>
        value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
      return decodeMountField(fields[3] ?? '') === '/' && cgroupPath?.startsWith('/')
        ? [{ point: decodeMountField(fields[4] ?? '') }]
        : [];
    });
  const mountPoint = mounts?.length === 1 ? mounts[0]?.point : undefined;
  const current = cgroupPath !== undefined && mountPoint !== undefined ? resolve(mountPoint, `.${cgroupPath}`) : '';
  const status = read('/proc/self/status') ?? '';
  const affinity =
    status.match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1]?.trim() ??
    cpus()
      .map((_cpu, i) => String(i))
      .join(',');
  return {
    platform: platform(),
    arch: arch(),
    osRelease: release(),
    cpuModel: cpus()[0]?.model.trim() || 'unknown',
    logicalCpus: cpus().length,
    totalMemoryBytes: totalmem(),
    ...effectiveCgroupLimits(read),
    ownCgroupCpuMax: current === '' ? null : (read(join(current, 'cpu.max'))?.trim() ?? null),
    ownCgroupMemoryMax: current === '' ? null : (read(join(current, 'memory.max'))?.trim() ?? null),
    cgroupSwapMax: current === '' ? null : (read(join(current, 'memory.swap.max'))?.trim() ?? null),
    cpuAffinity: affinity,
  };
}

export interface VisibleProfileInput {
  passed: boolean;
  environment: Pick<BenchReport['environment'], 'cgroupCpuMax' | 'cgroupMemoryMax'>;
  http: Pick<
    BenchReport['http'],
    'paced' | 'intervalMs' | 'warmupRequests' | 'measuredRequests' | 'warmupErrors' | 'errors' | 'elapsedMs'
  > & { routes: BenchReport['http']['routes'] };
}

function cpuQuota(raw: string | null): number | null {
  if (raw === null) return null;
  const parts = raw.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0] === 'max') return null;
  const quota = Number(parts[0]);
  const period = Number(parts[1]);
  if (!Number.isSafeInteger(quota) || !Number.isSafeInteger(period) || quota <= 0 || period <= 0) return null;
  return quota / period;
}

/** Violations of the published M6.2.3 2-vCPU/2-GiB paced profile. */
export function visibleProfileErrors(report: VisibleProfileInput): string[] {
  const errors: string[] = [];
  if (!report.passed) errors.push('the full benchmark report verdict must pass');
  const cpus = cpuQuota(report.environment.cgroupCpuMax);
  if (cpus !== 2) errors.push(`visible cgroup-v2 CPU quota must be exactly 2 vCPU (observed ${cpus ?? 'unavailable'})`);
  const memory = report.environment.cgroupMemoryMax;
  if (memory === null || !/^[0-9]+$/.test(memory.trim()) || Number(memory.trim()) !== 2 * 1024 ** 3)
    errors.push('visible cgroup-v2 memory.max must be exactly 2147483648 bytes (2 GiB)');
  if (report.http.paced !== true || report.http.intervalMs !== PACED_INTERVAL_MS)
    errors.push('HTTP requests must be paced every 100 ms (10 requests/second)');
  if (report.http.warmupRequests !== 300)
    errors.push('HTTP warmup must be exactly 300 requests (30 seconds at 10 requests/second)');
  if (report.http.measuredRequests !== 600) errors.push('HTTP measurement must be exactly 600 requests');
  if (report.http.elapsedMs < 59_000 || report.http.elapsedMs > 62_000)
    errors.push('HTTP measurement duration must be within 59-62 seconds');
  if (report.http.warmupErrors !== 0 || report.http.errors !== 0)
    errors.push('HTTP warmup and measurement must have zero errors');
  if (
    report.http.routes.history.requests !== 300 ||
    report.http.routes.feed.requests !== 300 ||
    report.http.routes.history.errors !== 0 ||
    report.http.routes.feed.errors !== 0 ||
    report.http.routes.history.p95Ms >= 300 ||
    report.http.routes.feed.p95Ms >= 300
  )
    errors.push('each HTTP route must have 300 measured requests, zero errors, and p95 below 300 ms');
  return errors;
}

// ---------------------------------------------------------------------------
// Markdown

const fmt = (n: number) => n.toLocaleString('en-US');
const ms = (n: number) => (Number.isInteger(n) ? `${n}` : n.toFixed(2));
const KIND_LABEL = { history: 'History', global: 'Global feed', following: 'Following feed' } as const;

function environmentRows(r: BenchReport): string[] {
  const e = r.environment;
  return [
    '| Item | Value |',
    '| --- | --- |',
    `| Runner | ${e.runner} |`,
    `| Node / SQLite | ${e.node} / ${e.sqlite} |`,
    `| Host | ${e.platform} ${e.arch} ${e.osRelease}; ${e.cpuModel}; ${e.logicalCpus} logical CPUs; ${fmt(e.totalMemoryBytes)} bytes RAM |`,
    `| Process cgroup cpu.max / memory.max / memory.swap.max | ${e.ownCgroupCpuMax ?? 'not present'} / ${e.ownCgroupMemoryMax ?? 'not present'} / ${e.cgroupSwapMax ?? 'not present'} |`,
    `| Tightest visible ancestor cpu.max / memory.max | ${e.cgroupCpuMax ?? 'unlimited'} / ${e.cgroupMemoryMax ?? 'unlimited'} |`,
    `| CPU affinity | ${e.cpuAffinity} |`,
    `| Commit / main bundle SHA-256 | ${e.commit} / ${e.bundleSha256} |`,
    `| Exact command | \`${e.command}\` |`,
    `| Visible process-profile checks | ${visibleProfileErrors(r).length === 0 ? 'match the paced 2-vCPU / 2-GiB values' : `not met: ${visibleProfileErrors(r).join('; ')}`} |`,
    `| Timer | ${e.timerIntegerMs ? 'integer milliseconds' : 'sub-millisecond (performance.now)'} |`,
  ];
}

function planSection(r: BenchReport): string[] {
  const p = r.plans;
  const off = r.reads.filter((x) => !x.planIndexed || x.seekFromLast === false);
  return [
    `## Query plans (${p.source}), SQLite ${p.sqlite}`,
    '',
    "node:sqlite reports no rows read, so the ADR 0004 §15 Q10 rows-read budgets are re-derived as EXPLAIN QUERY PLAN pins on the SQLite the Node host runs: a deep page must carry the keyset bound on its index range and seek from the cursor's last row (checked in the EXPLAIN bytecode, which catches the O(depth) anchor-keyed seek W6-02 found), and a bounded statistics window must read scrobbles only through a search bounded by both window ends (which catches the DID-only `scrobbles_stats` search W6-02 found). They are hard assertions in `the read-model bench records p50 and p95 for history, feed and stats on node:sqlite and asserts their query plans`; timings are reported, never asserted.",
    '',
    '| Read | Required plan |',
    '| --- | --- |',
    `| History | ${p.history} |`,
    `| Global feed | ${p.global} |`,
    `| Following feed | ${p.following} |`,
    `| Statistics (uncached) | ${p.stats} |`,
    `| Statistics (cached hit) | at most ${p.statsProbesWindowed} indexed probes for a window, ${p.statsProbesAll} for \`all\` |`,
    '',
    off.length === 0
      ? `Met: all ${r.reads.length} history and feed page statements plan as required.`
      : `**Not met** for ${off.length} of ${r.reads.length} reads: ${off.map((x) => x.name).join(', ')}.`,
  ];
}

function worstCaseSection(r: BenchReport): string[] {
  return [
    '## Worst cases (measured and reported, not asserted)',
    '',
    'ADR 0004 §15 Q10 names two worst cases outside the dense data. The suite measures them on their own database, so they cannot change the asserted reads. Every page is checked against an independent `OFFSET` query over the visible rows before it is timed; the dense p50 is the same kind of read, first page, on the dense scale set, for comparison only. Each one is listed under Follow-ups.',
    '',
    '| Case | Scenario | Page | p50 / p95 ms | Dense p50 ms | Page statement plan (scrobbles steps; the full plan is in the JSON) |',
    '| --- | --- | --- | --- | --- | --- |',
    ...r.worstCases.map(
      (w) =>
        `| \`${w.id}\` | ${w.scenario} | ${w.page}${w.page === 'deep' ? ` (${fmt(w.depth)})` : ''} | ${ms(w.p50Ms)} / ${ms(w.p95Ms)} | ${ms(w.denseP50Ms)} | ${w.plan
          .flatMap((d) => (/\bs USING\b|TEMP B-TREE/.test(d) ? [`\`${d}\``] : []))
          .join('; ')} |`,
    ),
  ];
}

function probeBudgetSection(r: BenchReport): string[] {
  const p = r.plans;
  const over = r.stats.filter((x) => !x.cached.withinProbeBudget);
  return [
    `## Cache-hit probe budget: at most ${p.statsProbesWindowed} statements for a window, ${p.statsProbesAll} for \`all\``,
    '',
    `The budget counts **every statement of the hit**, and each one must plan as an indexed SEARCH. A windowed hit reads the users row (\`stats_version\` and \`generation\`), the cache row and two EXISTS probes, one per moved window bound: ${p.statsProbesWindowed}. \`all\` has no lower bound, so it needs one EXISTS probe: ${p.statsProbesAll}. The suite asserts it in \`stats cache hit within ADR Q10 probe budget and equals uncached result\`.`,
    '',
    over.length === 0
      ? `Met: all ${r.stats.length} cached hits are within the budget.`
      : `**Not met** for ${over.length} of ${r.stats.length} cached hits.`,
  ];
}

const RUST_READ_MODELS_HISTORY = `## History: Rust candidate (superseded, kept for reference)

The final Linux x86_64 musl backend candidate was measured on 2026-10-06 UTC. Artifact SHA256: \`89ec2297963533f98b8fefde4e300b9f196e6e22ea5c5148133c75b2190f0777\`. It ran 100 users × 1,000 records in a 2-CPU / 2 GiB container: 30 s warmup at a nominal 10 requests/s with 0 errors, then 600 measured requests (alternating history and global feed, \`limit=20\`) over 60 s with 0 errors, p95 9.568 ms and median 2.846 ms against the 300 ms target. History and feed plans used \`scrobbles_owner_time\` and \`scrobbles_global_time\`. The sanitized result is [read_models.json](read_models.json), produced by \`scripts/benchmark_read_models.py\` and checked by \`scripts/test_benchmark.py\`.`;

const RUST_STATS_HISTORY = `## History: Rust candidate (superseded, kept for reference)

\`cargo test --locked -p atmusic-server --test stats_mutations\` ran \`delete_effect\`, \`update_artist\` and \`query_plan\` against isolated SQLite databases: fixed expected totals and rankings from \`docs/planning/TESTING.md\`, and for 100 DIDs × 1,000 signed records the captured production statistics SQL of all four windows planned as indexed DID/time searches, with a negative control that dropped the scrobble indexes in the owned temporary database and saw the global scan fail the check.`;

function reproduce(): string[] {
  return [
    '```sh',
    'run_root="work/bench/m6-$(date -u +%Y%m%dT%H%M%SZ)"',
    'systemd-run --user --scope -p CPUQuota=200% -p MemoryMax=2G -p MemorySwapMax=0 -- taskset --cpu-list 0,1 npx tsx scripts/benchmark-read-models.ts --paced --require-visible-profile --no-docs --out "$run_root/visible-profile/read-models.json"',
    'npx tsx scripts/benchmark-read-models.ts --paced --no-docs --out "$run_root/paced/read-models.json"  # paced local measurement; not M6.2.3 acceptance',
    'npx tsx scripts/benchmark-read-models.ts --no-docs --out "$run_root/unpaced/read-models.json"  # unpaced repository-gate run; never M6.2.3 acceptance',
    '```',
  ];
}

export function renderReadModelsDoc(r: BenchReport): string {
  const h = r.http;
  const d = r.dataset;
  const t = r.timings;
  const lines = [
    '# Read-model benchmark (node:sqlite on the Node host)',
    '',
    `Generated by \`scripts/benchmark-read-models.ts\` from the report of \`${r.generatedBy}\`. Local benchmark verdict: **${r.passed ? 'passed' : 'failed'}**; visible process-profile checks: **${visibleProfileErrors(r).length === 0 ? 'match' : 'not met'}**. Queries run on node:sqlite (SQLite ${r.environment.sqlite}) in the Node process that serves them (ADR 0005); the index plan is the reproducible quantity and is asserted, timings are recorded beside it. No network is involved.`,
    '',
    '## Environment',
    '',
    ...environmentRows(r),
    '',
    '## Dataset (M6.2.3 `benchmark_dataset`)',
    '',
    `${fmt(d.users)} users × ${fmt(d.rowsPerUser)} scrobbles = ${fmt(d.rows)} active rows, generator seed ${d.seed}, frozen clock ${r.frozenClock}. Each repository is a real signed commit (deterministic fixture keys); its signature is checked with the production \`verifyCommit\` (${d.verifiedCommits} commits), its MST is walked by the production range walker in chunks of at most 2,000 entries (${fmt(d.chunks)} chunks, the largest ${fmt(d.maxChunkEntries)} entries), and every chunk goes through the production \`applySnapshotChunk\` and \`completeSnapshot\` (${d.excluded} exclusions). Per user: ${d.distribution.artistsPerUser} artists × ${d.distribution.rowsPerArtist}, ${d.distribution.tracksPerUser} tracks × ${d.distribution.rowsPerTrack}, ${d.distribution.albumsPerUser} albums × ${d.distribution.rowsPerAlbum}, one listen every ${d.distribution.spacingSeconds} s, durations ${d.distribution.durationSeconds.min}–${d.distribution.durationSeconds.max} s from the seeded generator. Row digest (SHA-256) \`${d.digest}\`. Seeding took ${fmt(Math.round(d.seedMs))} ms.`,
    '',
    '## HTTP latency (M6.2.3 `benchmark_results`)',
    '',
    '| Measurement | Result |',
    '| --- | --- |',
    '| Path | HTTP bridge on 127.0.0.1:0 → production dispatcher and route table → IndexCore → node:sqlite |',
    `| Requests | ${h.endpoints.map((e) => `\`${e}\``).join(' alternating with ')}; every response must be 200 with 20 items and match the OpenAPI \`ScrobblePage\` schema |`,
    `| Pacing | ${h.paced ? `${h.intervalMs} ms between request starts (${1000 / h.intervalMs} requests/s)` : 'back to back (no pacing; the repository gate never sleeps)'} |`,
    `| Warmup | ${h.warmupRequests} requests, ${h.warmupErrors} errors (excluded from the latencies) |`,
    `| Measured | ${h.measuredRequests} requests in ${fmt(Math.round(h.elapsedMs))} ms, ${h.errors} errors |`,
    `| p95 (nearest rank ${h.p95Rank} of ${h.measuredRequests}) | ${ms(h.p95Ms)} ms; target below ${h.targetMs} ms |`,
    `| Route p95 | History: ${h.routes.history.p95Ms.toFixed(2)} ms (${h.routes.history.requests} requests, ${h.routes.history.errors} errors); feed: ${h.routes.feed.p95Ms.toFixed(2)} ms (${h.routes.feed.requests} requests, ${h.routes.feed.errors} errors) |`,
    `| Mean / median / p99 / max | ${ms(h.meanMs)} / ${ms(h.p50Ms)} / ${ms(h.p99Ms)} / ${ms(h.maxMs)} ms |`,
    `| Result | ${h.passed ? 'passed' : 'failed'} |`,
    '',
    '## Module time per page (limit 20)',
    '',
    `A second user set holds one user each with ${r.scales.map((s) => fmt(s.scrobbles)).join(', ')} scrobbles spread over two years, plus a viewer following all four (${fmt(r.scales.reduce((a, s) => a + s.scrobbles, 0))} rows). Deep pages continue a cursor whose anchor is the newest row and whose last row is halfway down. Cold is the first call after the database file was closed and reopened; p50 and p95 are nearest ranks over repeated calls of the synchronous module (no I/O happens inside it). All history pages: p50 ${ms(t.history.p50Ms)} ms, p95 ${ms(t.history.p95Ms)} ms (${t.history.runs} calls); all feed pages: p50 ${ms(t.feed.p50Ms)} ms, p95 ${ms(t.feed.p95Ms)} ms (${t.feed.runs} calls).`,
    '',
    '| Read | Scale | Page | Statements | Cold ms | p50 ms | p95 ms | Indexes in the page plan | Plan as required |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...r.reads.map(
      (x) =>
        `| ${KIND_LABEL[x.kind]} | ${x.scale === null ? 'all users' : fmt(x.scale)} | ${x.page}${x.page === 'deep' ? ` (${fmt(x.depth)})` : ''} | ${x.statements} | ${ms(x.coldMs)} | ${ms(x.p50Ms)} | ${ms(x.p95Ms)} | ${x.indexes.map((i) => `\`${i}\``).join(', ')} | ${x.planIndexed && x.seekFromLast !== false ? 'yes' : 'no'}${x.seekFromLast === true ? ' (seeks from the cursor)' : ''} |`,
    ),
    '',
    'Statistics are in [stats.md](stats.md).',
    '',
    ...planSection(r),
    '',
    ...worstCaseSection(r),
    '',
    '## Follow-ups',
    '',
    ...(r.followUps.length === 0
      ? ['None.']
      : r.followUps.map(
          (f) => `- \`${f.id}\`: ${f.summary} (measured ${ms(f.measured)}, threshold ${ms(f.threshold)})`,
        )),
    '',
    '## Reproduce',
    '',
    ...reproduce(),
    '',
    RUST_READ_MODELS_HISTORY,
    '',
  ];
  return lines.join('\n');
}

export function renderStatsDoc(r: BenchReport): string {
  const t = r.timings;
  const statsFollowUps = r.followUps.flatMap((f) => (f.id.startsWith('stats') ? [f] : []));
  const lines = [
    '# Statistics benchmark and cache (node:sqlite on the Node host)',
    '',
    `Generated by \`scripts/benchmark-read-models.ts\` from the report of \`${r.generatedBy}\` (environment in [read_models.md](read_models.md)). Each user's statistics (limit 10) are computed uncached at asOf = ${r.frozenClock} through the production \`statsWithCache\` (a miss, which stores the body), then requested again 250 ms later: the exact cache may reuse the body only after its indexed EXISTS probes show that no row crossed either window bound (ADR 0004 §5.8). Every listen sits at a half-second, so the 250 ms shift is provably empty and the second request is a hit; the hit must equal a fresh uncached computation at the later asOf. Then the production \`bumpStatsVersion\` invalidates the body, and the next request must be a miss that again equals that computation. The miss is checked against an oracle computed in JavaScript from the generated records, not from SQL.`,
    '',
    `Every uncached statement that reads scrobbles must SEARCH \`scrobbles_owner_time\` or \`scrobbles_stats\` by DID (never SCAN scrobbles) on SQLite ${r.plans.sqlite}; in a 7d, 30d or 365d window every scrobbles search must be bounded by \`did=? AND listened_at>? AND listened_at<?\`, so the rows read stay proportional to the window. Delete visibility SEARCHes an indexed record target via \`operations_record_target\` or the partial \`operations_scrobble_delete_target\`. Uncached over all scales and windows: p50 ${ms(t.stats.p50Ms)} ms, p95 ${ms(t.stats.p95Ms)} ms (${t.stats.runs} calls); cached hits: p50 ${ms(t.statsCached.p50Ms)} ms, p95 ${ms(t.statsCached.p95Ms)} ms (${t.statsCached.runs} calls).`,
    '',
    '| Scale | Window | Window rows | Statements | Uncached cold / p50 / p95 ms | Plans indexed | Probes (budget) | Cached p50 / p95 ms | Hit equal | After version bump | Within |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...r.stats.map(
      (s) =>
        `| ${fmt(s.scale)} | ${s.window} | ${fmt(s.windowRows)} | ${s.uncached.statements} | ${ms(s.uncached.coldMs)} / ${ms(s.uncached.p50Ms)} / ${ms(s.uncached.p95Ms)} | ${s.uncached.plansIndexed ? 'yes' : 'no'} | ${s.cached.probes} of ${s.cached.probeBudget} (${s.cached.probeKinds.join(', ')})${s.cached.probesIndexed ? '' : ' (not indexed)'}${s.cached.withinProbeBudget ? '' : ' **over**'} | ${ms(s.cached.p50Ms)} / ${ms(s.cached.p95Ms)} | ${s.equalsUncached ? 'yes' : 'no'} | ${s.afterVersionBump.cache ?? 'none'}, ${s.afterVersionBump.equalsUncached ? 'equal' : 'not equal'} | ${s.withinBudget ? 'yes' : 'no'} |`,
    ),
    '',
    ...probeBudgetSection(r),
    '',
    'Query plans: `worker/test/read/stats-plan.test.ts` pins indexed DID/time searches for every statistics and cache-probe statement over 100 × 1,000 seeded rows, with a negative control that drops the scrobble indexes; `worker/test/acceptance/query-plans.test.ts` covers M6.2.3 `slow_query_detection`.',
    '',
    '## Follow-ups',
    '',
    ...(statsFollowUps.length === 0
      ? ['None.']
      : statsFollowUps.map(
          (f) => `- \`${f.id}\`: ${f.summary} (measured ${ms(f.measured)}, threshold ${ms(f.threshold)})`,
        )),
    '',
    '## Reproduce',
    '',
    ...reproduce(),
    '',
    RUST_STATS_HISTORY,
    '',
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI

interface CliArgs {
  paced: boolean;
  requireVisibleProfile: boolean;
  out: string;
  docs: boolean;
  render: string | null;
}

function parseArgs(argv: readonly string[]): { args: CliArgs } | { error: string } {
  const args: CliArgs = {
    paced: false,
    requireVisibleProfile: false,
    out: DEFAULT_REPORT_PATH,
    docs: true,
    render: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--paced') args.paced = true;
    else if (a === '--require-visible-profile') args.requireVisibleProfile = true;
    else if (a === '--no-docs') args.docs = false;
    else if (a === '--out' || a === '--render') {
      const path = argv[i + 1];
      if (path === undefined) return { error: `${a} requires a path` };
      if (a === '--out') args.out = resolve(path);
      else args.render = resolve(path);
      i++;
    } else return { error: `unknown argument ${a}` };
  }
  return { args };
}

interface VitestJson {
  testResults: Array<{ assertionResults: Array<{ title: string; status: string }> }>;
}

function parseVitestJson(value: JsonValue): VitestJson | null {
  if (!isRecord(value) || !Array.isArray(value.testResults)) return null;
  const testResults: VitestJson['testResults'] = [];
  for (const result of value.testResults) {
    if (!isRecord(result) || !Array.isArray(result.assertionResults)) return null;
    const assertionResults: VitestJson['testResults'][number]['assertionResults'] = [];
    for (const assertion of result.assertionResults) {
      if (!isRecord(assertion) || typeof assertion.title !== 'string' || typeof assertion.status !== 'string')
        return null;
      assertionResults.push({ title: assertion.title, status: assertion.status });
    }
    testResults.push({ assertionResults });
  }
  return { testResults };
}

function loadVitestJson(path: string): VitestJson | null {
  try {
    return parseVitestJson(JSON.parse(readFileSync(path, 'utf8')) as JsonValue);
  } catch {
    return null;
  }
}

/** Names of the named tests that did not pass in a vitest JSON report. */
export function missingNamedTests(report: VitestJson, named: readonly string[] = namedTests()): string[] {
  const passed = new Set(
    report.testResults.flatMap((file) =>
      file.assertionResults.flatMap((test) => (test.status === 'passed' ? [test.title] : [])),
    ),
  );
  return named.filter((title) => !passed.has(title));
}

type ReportLoad = { report: BenchReport } | { error: string };

function loadReport(path: string): ReportLoad {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    const errors = reportErrors(value);
    if (errors.length > 0) return { error: `${path} is not a valid benchmark report:\n${errors.join('\n')}` };
    return { report: value as BenchReport };
  } catch (error) {
    return { error: `could not load ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function writeDocs(report: BenchReport): void {
  writeFileSync(READ_MODELS_DOC, renderReadModelsDoc(report));
  writeFileSync(STATS_DOC, renderStatsDoc(report));
  console.log(`benchmark: wrote ${relative(REPO_ROOT, READ_MODELS_DOC)} and ${relative(REPO_ROOT, STATS_DOC)}`);
}

export function main(argv: readonly string[]): number {
  const parsedArgs = parseArgs(argv);
  if ('error' in parsedArgs) {
    console.error(`benchmark: ${parsedArgs.error}`);
    return 2;
  }
  const args = parsedArgs.args;
  if (args.render !== null) {
    const loaded = loadReport(args.render);
    if ('error' in loaded) {
      console.error(`benchmark: ${loaded.error}`);
      return 2;
    }
    const report = loaded.report;
    writeDocs(report);
    const profileErrors = visibleProfileErrors(report);
    if (args.requireVisibleProfile && profileErrors.length > 0) {
      console.error(`benchmark: visible M6.2.3 process profile not met:\n${profileErrors.join('\n')}`);
      return 1;
    }
    return 0;
  }
  if (args.requireVisibleProfile && !args.paced) {
    console.error('benchmark: --require-visible-profile requires --paced');
    return 2;
  }
  mkdirSync(dirname(args.out), { recursive: true });
  rmSync(args.out, { force: true });
  const vitestJson = join(dirname(args.out), 'read-models.vitest.json');
  rmSync(vitestJson, { force: true });
  const run = spawnSync(
    'npx',
    [
      'vitest',
      'run',
      '--config',
      'vitest.bench.config.ts',
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${vitestJson}`,
    ],
    {
      cwd: join(REPO_ROOT, 'worker'),
      stdio: 'inherit',
      env: {
        ...process.env,
        ATMUSIC_BENCH_OUT: args.out,
        ATMUSIC_BENCH_PACED: args.paced ? '1' : '0',
        ATMUSIC_BENCH_COMMAND: process.env.ATMUSIC_BENCH_COMMAND ?? process.argv.slice(1).join(' '),
      },
    },
  );
  const vitestReport = existsSync(vitestJson) ? loadVitestJson(vitestJson) : null;
  const missing = vitestReport === null ? namedTests() : missingNamedTests(vitestReport);
  // A failing run still documents what it measured: a valid report is
  // rendered (its verdict says failed), and the exit status stays nonzero.
  let report: BenchReport | null = null;
  if (existsSync(args.out)) {
    const loaded = loadReport(args.out);
    if ('error' in loaded) console.error(`benchmark: ${loaded.error}`);
    else report = loaded.report;
  }
  const profileErrors = report === null ? ['no valid benchmark report'] : visibleProfileErrors(report);
  if (report !== null) {
    console.log(
      `benchmark: ${relative(REPO_ROOT, args.out)} p95 ${report.http.p95Ms} ms (${report.http.errors} errors), passed=${report.passed}`,
    );
    if (args.requireVisibleProfile) {
      if (profileErrors.length === 0) {
        console.log(
          'benchmark: visible process cgroup, affinity, and paced request profile checks passed; this is not full M6.2.3 acceptance',
        );
      } else {
        console.error(`benchmark: visible M6.2.3 process profile not met:\n${profileErrors.join('\n')}`);
      }
    }
    if (args.docs) writeDocs(report);
  } else {
    console.error(`benchmark: no report at ${relative(REPO_ROOT, args.out)}`);
  }
  if (run.status !== 0) console.error(`benchmark: vitest exited with status ${run.status ?? run.signal}`);
  if (missing.length > 0) console.error(`benchmark: named tests did not pass:\n${missing.join('\n')}`);
  return run.status === 0 &&
    missing.length === 0 &&
    report?.passed === true &&
    (!args.requireVisibleProfile || profileErrors.length === 0)
    ? 0
    : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
