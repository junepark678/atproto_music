import { describe, expect, it, vi } from 'vitest';
import {
  effectiveCgroupLimits,
  hostFacts,
  main,
  type VisibleProfileInput,
  visibleProfileErrors,
} from '../benchmark-read-models';

const valid: VisibleProfileInput = {
  passed: true,
  environment: {
    cgroupCpuMax: '200000 100000',
    cgroupMemoryMax: '2147483648',
    cpuAffinity: '0-1',
    bundleSha256: 'a'.repeat(64),
  },
  http: {
    paced: true,
    intervalMs: 100,
    warmupRequests: 300,
    measuredRequests: 600,
    warmupErrors: 0,
    errors: 0,
    elapsedMs: 60_000,
    routes: {
      history: { requests: 300, errors: 0, p95Ms: 100 },
      feed: { requests: 300, errors: 0, p95Ms: 120 },
    },
  },
};

describe('M6.2.3 visible process-profile subgate', () => {
  it('accepts the exact 2-vCPU/2-GiB host and paced 30 s + 60 s request schedule', () => {
    expect(visibleProfileErrors(valid)).toEqual([]);
    // Quota and period may vary as long as their ratio is exactly two CPUs.
    expect(
      visibleProfileErrors({
        ...valid,
        environment: { ...valid.environment, cgroupCpuMax: '400000 200000' },
      }),
    ).toEqual([]);
  });

  it('rejects unbounded resources, unpaced requests, the wrong counts, duration, errors, and report verdict', () => {
    const rejected = visibleProfileErrors({
      ...valid,
      passed: false,
      environment: { ...valid.environment, cgroupCpuMax: 'max 100000', cgroupMemoryMax: 'max' },
      http: {
        ...valid.http,
        paced: false,
        intervalMs: 0,
        warmupRequests: 0,
        measuredRequests: 599,
        warmupErrors: 1,
        errors: 1,
        elapsedMs: 58_000,
      },
    });
    expect(rejected).toEqual([
      'the full benchmark report verdict must pass',
      'visible cgroup-v2 CPU quota must be exactly 2 vCPU (observed max 100000)',
      'visible cgroup-v2 memory.max must be exactly 2147483648 bytes (2 GiB)',
      'HTTP requests must be paced every 100 ms (10 requests/second)',
      'HTTP warmup must be exactly 300 requests (30 seconds at 10 requests/second)',
      'HTTP measurement must be exactly 600 requests',
      'HTTP measurement duration must be within 59-62 seconds',
      'HTTP warmup and measurement must have zero errors',
    ]);
  });

  it('uses the tightest current or ancestor cgroup limit and fails closed when hierarchy data is missing', () => {
    const files = new Map([
      ['/proc/self/cgroup', '0::/user.slice/atmusic.service'],
      ['/sys/fs/cgroup/user.slice/atmusic.service/cpu.max', '400000 200000'],
      ['/sys/fs/cgroup/user.slice/atmusic.service/memory.max', '3221225472'],
      ['/sys/fs/cgroup/user.slice/cpu.max', '300000 100000'],
      ['/sys/fs/cgroup/user.slice/memory.max', '2147483648'],
    ]);
    const readFile = (path: string) => files.get(path) ?? null;
    expect(effectiveCgroupLimits(readFile)).toEqual({
      cgroupCpuMax: '400000 200000',
      cgroupMemoryMax: '2147483648',
    });

    files.set('/sys/fs/cgroup/user.slice/atmusic.service/cpu.max', '400000 100000');
    files.set('/sys/fs/cgroup/user.slice/atmusic.service/memory.max', '2147483648');
    files.set('/sys/fs/cgroup/user.slice/cpu.max', '200000 100000');
    files.set('/sys/fs/cgroup/user.slice/memory.max', '1073741824');
    expect(effectiveCgroupLimits(readFile)).toEqual({
      cgroupCpuMax: '200000 100000',
      cgroupMemoryMax: '1073741824',
    });

    files.delete('/sys/fs/cgroup/user.slice/memory.max');
    expect(effectiveCgroupLimits(readFile)).toEqual({ cgroupCpuMax: null, cgroupMemoryMax: null });
  });

  it('treats a hierarchy root without limit files as unlimited, but not one with only one of them', () => {
    const files = new Map([
      ['/proc/self/cgroup', '0::/scope'],
      ['/sys/fs/cgroup/scope/cpu.max', '200000 100000'],
      ['/sys/fs/cgroup/scope/memory.max', '2147483648'],
    ]);
    const readFile = (path: string) => files.get(path) ?? null;
    expect(effectiveCgroupLimits(readFile)).toEqual({ cgroupCpuMax: '200000 100000', cgroupMemoryMax: '2147483648' });
    files.set('/sys/fs/cgroup/cpu.max', 'malformed');
    files.set('/sys/fs/cgroup/memory.max', 'max');
    expect(effectiveCgroupLimits(readFile)).toEqual({ cgroupCpuMax: null, cgroupMemoryMax: null });
    files.delete('/sys/fs/cgroup/cpu.max');
    files.set('/sys/fs/cgroup/memory.max', 'max');
    expect(effectiveCgroupLimits(readFile)).toEqual({ cgroupCpuMax: null, cgroupMemoryMax: null });
  });

  it('fails closed when a limit file below the root is missing or malformed', () => {
    const files = new Map([
      ['/proc/self/cgroup', '0::/slice/scope'],
      ['/sys/fs/cgroup/slice/scope/cpu.max', '200000 100000'],
      ['/sys/fs/cgroup/slice/scope/memory.max', '2147483648'],
      ['/sys/fs/cgroup/slice/cpu.max', 'max 100000'],
      ['/sys/fs/cgroup/slice/memory.max', 'max'],
    ]);
    const readFile = (path: string) => files.get(path) ?? null;
    files.delete('/sys/fs/cgroup/slice/memory.max');
    expect(effectiveCgroupLimits(readFile)).toEqual({ cgroupCpuMax: null, cgroupMemoryMax: null });
    files.set('/sys/fs/cgroup/slice/memory.max', 'max');
    files.set('/sys/fs/cgroup/slice/scope/cpu.max', 'broken');
    expect(effectiveCgroupLimits(readFile)).toEqual({ cgroupCpuMax: null, cgroupMemoryMax: null });
    files.delete('/sys/fs/cgroup/slice/scope/cpu.max');
    files.delete('/sys/fs/cgroup/slice/scope/memory.max');
    expect(effectiveCgroupLimits(readFile)).toEqual({ cgroupCpuMax: null, cgroupMemoryMax: null });
    files.set('/sys/fs/cgroup/slice/scope/cpu.max', '200000 100000');
    files.set('/sys/fs/cgroup/slice/scope/memory.max', '2147483648');
  });

  it.each([
    ['150000 100000', '2G'],
    ['2e5 1e5', '2147483648.0'],
    ['0x30d40 0x186a0', '0x80000000'],
    [null, null],
  ])('rejects a cpu.max of %s and a memory.max of %s', (cgroupCpuMax, cgroupMemoryMax) => {
    const errors = visibleProfileErrors({
      ...valid,
      environment: { ...valid.environment, cgroupCpuMax, cgroupMemoryMax },
    });
    expect(errors).toEqual([
      `visible cgroup-v2 CPU quota must be exactly 2 vCPU (observed ${cgroupCpuMax ?? 'unavailable'})`,
      'visible cgroup-v2 memory.max must be exactly 2147483648 bytes (2 GiB)',
    ]);
    const files: Record<string, string | null> = {
      '/proc/self/cgroup': '0::/scope',
      '/sys/fs/cgroup/scope/cpu.max': '200000 100000',
      '/sys/fs/cgroup/scope/memory.max': '2147483648',
    };
    const unknown = { cgroupCpuMax: null, cgroupMemoryMax: null };
    if (cgroupCpuMax !== '150000 100000') {
      const cpu = { ...files, '/sys/fs/cgroup/scope/cpu.max': cgroupCpuMax };
      expect(effectiveCgroupLimits((path) => cpu[path as keyof typeof cpu] ?? null)).toEqual(unknown);
    }
    const memory = { ...files, '/sys/fs/cgroup/scope/memory.max': cgroupMemoryMax };
    expect(effectiveCgroupLimits((path) => memory[path as keyof typeof memory] ?? null)).toEqual(unknown);
  });

  it.each(['3,7', '4-5'])('accepts the two-CPU affinity %s', (cpuAffinity) => {
    expect(visibleProfileErrors({ ...valid, environment: { ...valid.environment, cpuAffinity } })).toEqual([]);
  });

  it.each(['0', '0-2', '0-1,4', '0-1,7-3', '0,0', 'unknown', ''])('rejects the CPU affinity %j', (cpuAffinity) => {
    expect(visibleProfileErrors({ ...valid, environment: { ...valid.environment, cpuAffinity } })).toEqual([
      `the process must be pinned to exactly 2 CPUs (observed ${cpuAffinity})`,
    ]);
  });

  it('fails instead of reporting no limit when a root limit file cannot be read', () => {
    const files = new Map([
      ['/proc/self/cgroup', '0::/scope'],
      ['/sys/fs/cgroup/scope/cpu.max', '200000 100000'],
      ['/sys/fs/cgroup/scope/memory.max', '2147483648'],
    ]);
    const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const readFile = (path: string) => {
      if (path === '/sys/fs/cgroup/cpu.max') throw denied;
      return files.get(path) ?? null;
    };
    expect(() => hostFacts(readFile)).toThrow(denied);
  });

  it('rejects a route that misses its own request-count, error, or p95 requirement', () => {
    const errors = visibleProfileErrors({
      ...valid,
      http: { ...valid.http, routes: { ...valid.http.routes, history: { requests: 300, errors: 1, p95Ms: 301 } } },
    });
    expect(errors).toContain('each HTTP route must have 300 measured requests, zero errors, and p95 below 300 ms');
  });

  it('requires paced requests before checking the visible process profile', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(main(['--require-visible-profile'])).toBe(2);
      expect(error).toHaveBeenCalledWith('benchmark: --require-visible-profile requires --paced');
    } finally {
      error.mockRestore();
    }
  });
});
