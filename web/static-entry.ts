import { STATIC_FILES, STATIC_HEADER_RULES } from 'virtual:atmusic-static-manifest';
import type { ErrorEnvelope } from '@atmusic/core/api-types';
import { DEFAULT_STATUS } from '@atmusic/core/errors';
import { isInternalPath, isRootHandshake, isRouterPath } from '@atmusic/core/host-routing';
import { isSpaWebPath, safeWebPath } from '@atmusic/core/static-web-policy';

export interface StaticEnvironment {
  /** Explicit platform asset binding. Must return an exact file or 404, with redirects manual. */
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** Trusted same-origin API service. Implementations must honor redirect:'manual'. */
  API: { fetch(request: Request): Promise<Response> };
}

const privateHeaders = new Set([
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-forwarded-prefix',
  'x-real-ip',
  'x-original-url',
  'x-rewrite-url',
  'forwarded',
  'cf-connecting-ip',
  'true-client-ip',
  'cf-ray',
  'proxy-authorization',
  'proxy-authenticate',
  'x-envoy-external-address',
]);
const hopHeaders = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
]);

function cleanApiRequest(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const name of privateHeaders) headers.delete(name);
  for (const name of (headers.get('connection') ?? '').split(',')) if (name.trim()) headers.delete(name.trim());
  for (const name of hopHeaders) headers.delete(name);
  headers.delete('host');
  const url = new URL(request.url);
  return new Request(url, {
    method: request.method,
    headers,
    body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
    redirect: 'manual',
    signal: request.signal,
    ...(request.body ? { duplex: 'half' as const } : {}),
  });
}

const reserved = (path: string) =>
  path.split('/').some((part) => part === '_worker.js' || part === '_headers' || part === '_redirects');
function assetRequest(request: Request, path: string): Request {
  const url = new URL(request.url);
  // Encode each decoded segment before assigning it, so `//` can never become an authority.
  url.pathname = path
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  url.search = '';
  return new Request(url, {
    method: request.method,
    headers: new Headers(),
    redirect: 'manual',
    signal: request.signal,
  });
}
function noStore(response: Response, head = false): Response {
  const headers = new Headers(response.headers);
  headers.set('cache-control', 'no-store');
  headers.delete('cdn-cache-control');
  headers.delete('cloudflare-cdn-cache-control');
  headers.delete('surrogate-control');
  if (head) {
    void response.body?.cancel().catch(() => undefined);
  }
  return new Response(head ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
function staticResponse(response: Response, path: string, head: boolean): Response {
  const headers = new Headers(response.headers);
  for (const rule of STATIC_HEADER_RULES) {
    const source = rule.pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/:[A-Za-z][A-Za-z0-9_]*/g, '[^/]+');
    if (new RegExp(`^${source}$`).test(path)) for (const [name, value] of rule.headers) headers.set(name, value);
  }
  headers.delete('cdn-cache-control');
  headers.delete('cloudflare-cdn-cache-control');
  headers.delete('surrogate-control');
  if (head) void response.body?.cancel().catch(() => undefined);
  return new Response(head ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
function failure(code: 'not_found' | 'not_ready'): Response {
  const requestId = crypto.randomUUID();
  const message =
    code === 'not_ready' ? 'The service is temporarily unavailable.' : 'The resource is absent or inactive.';
  const body: ErrorEnvelope = { error: { code, message, requestId } };
  return Response.json(body, {
    status: DEFAULT_STATUS[code],
    headers: { 'cache-control': 'no-store', 'x-request-id': requestId },
  });
}

async function dispatch(request: Request, env: StaticEnvironment): Promise<Response> {
  const url = new URL(request.url);
  if (isInternalPath(url.pathname)) return failure('not_found');
  if (isRouterPath(url.pathname) || isRootHandshake(request.method, url)) {
    try {
      return noStore(await env.API.fetch(cleanApiRequest(request)), request.method === 'HEAD');
    } catch {
      return failure('not_ready');
    }
  }
  const path = safeWebPath(url.pathname);
  if (path === null || reserved(path) || !['GET', 'HEAD'].includes(request.method)) return failure('not_found');
  const key = path === '/' ? '/index.html' : path;
  const assetPath = STATIC_FILES.has(key) ? key : isSpaWebPath(path) ? '/index.html' : null;
  if (assetPath === null) return failure('not_found');
  try {
    const response = await env.ASSETS.fetch(assetRequest(request, assetPath));
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return failure('not_found');
    }
    return staticResponse(response, assetPath === '/index.html' ? '/' : assetPath, request.method === 'HEAD');
  } catch {
    return failure('not_found');
  }
}

export default {
  async fetch(request: Request, env: StaticEnvironment): Promise<Response> {
    const response = await dispatch(request, env);
    if (request.method !== 'HEAD' || response.body === null) return response;
    await response.body.cancel().catch(() => undefined);
    return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
  },
};
