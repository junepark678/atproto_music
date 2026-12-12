// @vitest-environment node
// @ts-expect-error Node APIs are available to the Vitest runner only.
import { execFileSync } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import { ApiClient } from '../src/api/client';
import type { StaticEnvironment } from '../static-entry';

// Build the offline artifact on demand so clean `npm test` needs no prior generated output.
let entry: { fetch(request: Request, env: StaticEnvironment): Promise<Response> };
beforeAll(async () => {
  execFileSync('npm', ['run', 'build:static-web'], { cwd: new URL('../../', import.meta.url), stdio: 'inherit' });
  // @ts-expect-error generated build artifact
  entry = (await import('../runtime/_worker.js')).default;
}, 90_000);
function env(
  api: (request: Request) => Promise<Response>,
  assets: (request: Request) => Promise<Response>,
): StaticEnvironment {
  return { API: { fetch: api }, ASSETS: { fetch: assets } };
}

describe('standalone Fetch static runtime artifact', () => {
  it('routes APIs preserving public URL and user credentials while stripping client/proxy metadata', async () => {
    let seen: Request | undefined;
    const response = await entry.fetch(
      new Request('https://public.test/api/x?q=1', {
        headers: { cookie: 'secret', authorization: 'Bearer x', 'x-forwarded-for': 'spoof' },
      }),
      env(
        async (r) => {
          seen = r;
          return Response.json(
            { ok: true },
            { headers: { 'cdn-cache-control': 'public', 'cloudflare-cdn-cache-control': 'public, max-age=3600' } },
          );
        },
        async () => new Response('asset'),
      ),
    );
    expect(seen?.url).toBe('https://public.test/api/x?q=1');
    expect(seen?.headers.get('cookie')).toBe('secret');
    expect(seen?.headers.get('authorization')).toBe('Bearer x');
    expect(seen?.headers.has('x-forwarded-for')).toBe(false);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('cdn-cache-control')).toBe(false);
    expect(response.headers.has('cloudflare-cdn-cache-control')).toBe(false);
  });

  it('dispatches every API prefix and root handshake, and leaves API misses out of SPA fallback', async () => {
    for (const path of ['/api/', '/health/', '/oauth/', '/2.0', '/2.0/', '/1/', '/audioscrobbler/']) {
      let calls = 0;
      const response = await entry.fetch(
        new Request(`https://public.test${path}`),
        env(
          async () => {
            calls++;
            return new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/' } });
          },
          async () => {
            throw Error('asset fallback');
          },
        ),
      );
      expect(calls).toBe(1);
      expect(response.status).toBe(302);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    for (const method of ['GET', 'HEAD']) {
      let called = false;
      await entry.fetch(
        new Request('https://public.test/?hs=true', { method }),
        env(
          async () => {
            called = true;
            return new Response(null);
          },
          async () => new Response('asset'),
        ),
      );
      expect(called).toBe(true);
    }
    let calls = 0;
    const response = await entry.fetch(
      new Request('https://public.test/internal/x'),
      env(
        async () => {
          throw Error('internal');
        },
        async () => {
          calls++;
          return new Response('html');
        },
      ),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: 'not_found', requestId: response.headers.get('x-request-id') },
    });
    expect(calls).toBe(0);
  });

  it('strips hop-by-hop nominated headers and preserves API POST bodies', async () => {
    let seen: Request | undefined;
    const request = new Request('https://public.test/api/write', {
      method: 'POST',
      body: '{"x":1}',
      headers: {
        connection: 'x-secret, keep-alive',
        'x-secret': 'spoof',
        'keep-alive': 'timeout=2',
        'proxy-authorization': 'Basic secret',
        'x-forwarded-host': 'evil',
        authorization: 'Bearer user',
      },
    });
    await entry.fetch(
      request,
      env(
        async (r) => {
          seen = r;
          return new Response('ok');
        },
        async () => new Response('asset'),
      ),
    );
    expect(await seen?.text()).toBe('{"x":1}');
    expect(seen?.headers.has('x-secret')).toBe(false);
    expect(seen?.headers.has('keep-alive')).toBe(false);
    expect(seen?.headers.has('proxy-authorization')).toBe(false);
    expect(seen?.headers.has('x-forwarded-host')).toBe(false);
    expect(seen?.headers.get('authorization')).toBe('Bearer user');
  });

  it('strips all asset request headers and applies generated policy with a bodyless HEAD', async () => {
    let seen: Request | undefined;
    const response = await entry.fetch(
      new Request('https://public.test/settings?token=secret', {
        headers: { cookie: 'x', authorization: 'x', range: 'bytes=0-2', 'if-none-match': 'secret' },
      }),
      env(
        async () => new Response(),
        async (r) => {
          seen = r;
          return new Response('index', { headers: { 'cache-control': 'wrong', 'cdn-cache-control': 'private' } });
        },
      ),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('index');
    expect(seen?.url).toBe('https://public.test/index.html');
    expect([...(seen?.headers ?? [])].length).toBe(0);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.headers.has('cdn-cache-control')).toBe(false);
    expect(response.headers.has('cloudflare-cdn-cache-control')).toBe(false);
    const head = await entry.fetch(
      new Request('https://public.test/', { method: 'HEAD' }),
      env(
        async () => new Response(),
        async () => new Response('body'),
      ),
    );
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
  });

  it('rejects reserved runtime/config paths, unknown files and unsafe encodings without calling assets', async () => {
    let calls = 0;
    const bindings = env(
      async () => new Response('api'),
      async () => {
        calls++;
        return new Response('index');
      },
    );
    for (const path of [
      '/_worker.js',
      '/_headers',
      '/_redirects',
      '/unknown',
      '/api-like',
      '/%2f%2fevil',
      '/%252e%252e',
      '/%ff',
      '/assets/%2e%2e/secret',
    ]) {
      expect((await entry.fetch(new Request(`https://public.test${path}`), bindings)).status, path).toBe(404);
    }
    expect(calls).toBe(0);
    let canonical: string | undefined;
    const encoded = await entry.fetch(
      new Request('https://public.test/%69ndex.html'),
      env(
        async () => new Response(),
        async (r) => {
          canonical = new URL(r.url).pathname;
          return new Response('index');
        },
      ),
    );
    expect(encoded.status).toBe(200);
    expect(canonical).toBe('/index.html');
    const doubleSlash = await entry.fetch(new Request('https://public.test//authority-like'), bindings);
    expect(doubleSlash.status).toBe(404);
    expect(calls).toBe(0);
  });

  it('serves root and SPA paths from an exact file binding and isolates users', async () => {
    const bindings = env(
      async (r) => new Response(r.headers.get('cookie'), { headers: { 'cloudflare-cdn-cache-control': 'public' } }),
      async (r) =>
        new URL(r.url).pathname === '/index.html' ? new Response('exact index') : new Response(null, { status: 404 }),
    );
    for (const path of ['/', '/settings'])
      expect(await (await entry.fetch(new Request(`https://public.test${path}`), bindings)).text()).toBe('exact index');
    for (const cookie of ['user=a', 'user=b']) {
      const response = await entry.fetch(new Request('https://public.test/api/me', { headers: { cookie } }), bindings);
      expect(await response.text()).toBe(cookie);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.has('cloudflare-cdn-cache-control')).toBe(false);
    }
    const missing = await entry.fetch(new Request('https://public.test/api/me', { method: 'HEAD' }), {
      ASSETS: bindings.ASSETS,
    } as StaticEnvironment);
    expect(missing.status).toBe(503);
    expect(missing.body).toBeNull();
  });

  it('reports an unavailable API as a typed error to the web client', async () => {
    const client = new ApiClient({
      fetch: (path) => entry.fetch(new Request(new URL(String(path), 'https://public.test')), {} as StaticEnvironment),
    });
    await expect(client.meta()).rejects.toMatchObject({
      name: 'ApiError',
      status: 503,
      code: 'not_ready',
      requestId: expect.any(String),
    });
  });

  it('returns generic no-store 503 if the trusted API binding fails', async () => {
    const response = await entry.fetch(
      new Request('https://public.test/oauth/callback'),
      env(
        async () => {
          throw new Error('secret');
        },
        async () => new Response('asset'),
      ),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('cdn-cache-control')).toBe(false);
    expect(response.headers.has('cloudflare-cdn-cache-control')).toBe(false);
    expect(await response.text()).not.toContain('secret');
  });
});
