// Read-model benchmark on Node 26 (W6-02, ported by N4-03; ADR 0005 §15.1,
// §15.3).
//
// The suite runs in plain Node over node:sqlite: the data enters through the
// production verify + apply path, the module reads are timed in-process, and
// the HTTP measurements go through the production Node composition
// (test/composition/support.ts: compose, the dispatcher and the HTTP bridge on
// 127.0.0.1:0). Inputs, through `provide.bench`: the report schema and
// constants of scripts/benchmark-read-models.ts (which the suite validates its
// report against before it writes it), the output path (ATMUSIC_BENCH_OUT,
// default work/bench/read-models.json), the pacing (ATMUSIC_BENCH_PACED=1:
// 100 ms between requests; otherwise none, so the repository gate never
// sleeps), the host facts and the suite's named tests. Large fixtures live
// only in this project (ADR 0005 §15.1 gate duration).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import {
  BENCH_REPORT_SCHEMA,
  DEFAULT_REPORT_PATH,
  hostFacts,
  namedTests,
  PACED_INTERVAL_MS,
  PINNED_SQLITE,
  REPO_ROOT,
  REPORT_SCHEMA_ID,
} from '../scripts/benchmark-read-models.ts';

/** null only when the file does not exist: an unreadable limit must not look like no limit. */
function readIfPresent(path: string): string | null {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
const bundle = `${REPO_ROOT}/worker/dist/node/main.mjs`;

export default defineConfig({
  test: {
    name: 'worker-bench',
    environment: 'node',
    include: ['test/bench/**/*.test.ts'],
    provide: {
      bench: {
        schema: BENCH_REPORT_SCHEMA,
        schemaId: REPORT_SCHEMA_ID,
        pinnedSqlite: PINNED_SQLITE,
        outPath: process.env.ATMUSIC_BENCH_OUT ?? DEFAULT_REPORT_PATH,
        intervalMs: process.env.ATMUSIC_BENCH_PACED === '1' ? PACED_INTERVAL_MS : 0,
        repoRoot: REPO_ROOT,
        host: hostFacts(readIfPresent),
        commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim(),
        bundleSha256: existsSync(bundle) ? createHash('sha256').update(readFileSync(bundle)).digest('hex') : null,
        command: process.env.ATMUSIC_BENCH_COMMAND ?? 'vitest run --config vitest.bench.config.ts',
        namedTests: namedTests(),
      },
    },
    testTimeout: 900_000,
    hookTimeout: 900_000,
  },
});
