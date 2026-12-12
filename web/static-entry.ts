import { isInternalPath, isRootHandshake, isRouterPath } from '@atmusic/core/host-routing';
import { isSpaWebPath, safeWebPath } from '@atmusic/core/static-web-policy';

export interface StaticEnvironment {
  /** Platform static output binding. */
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** Explicitly trusted same-origin API service binding. It is never selected from request input. */
  API: { fetch(request: Request): Promise<Response> };
}

const privateHeaders = new Set(['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'cf-connecting-ip', 'true-client-ip', 'x-real-ip', 'cf-ray']);
function cleanApiRequest(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const name of privateHeaders) headers.delete(name);
  headers.delete('host');
  const url = new URL(request.url);
  // Keep the caller's original public origin and path; binding choice is fixed by deployment configuration.
  return new Request(url, { method: request.method, headers, body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body, redirect: 'manual', signal: request.signal, ...(request.body ? { duplex: 'half' as const } : {}) });
}

function cleanAssetRequest(request: Request, path: string, method = request.method): Request {
  const headers = new Headers();
  for (const name of ['if-none-match', 'if-modified-since', 'range']) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const url = new URL(request.url);
  url.pathname = path;
  url.search = '';
  return new Request(url, { method, headers, redirect: 'manual', signal: request.signal });
}

function noStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('cache-control', 'no-store');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
function missing(): Response { return noStore(Response.json({ code: 404, error: 'not_found' }, { status: 404 })); }
function unavailable(): Response { return noStore(Response.json({ code: 503, error: 'service_unavailable' }, { status: 503 })); }

async function dispatch(request: Request, env: StaticEnvironment): Promise<Response> {
  const url = new URL(request.url);
  if (isInternalPath(url.pathname)) return missing();
  if (isRouterPath(url.pathname) || isRootHandshake(request.method, url)) {
    try { return noStore(await env.API.fetch(cleanApiRequest(request))); }
    catch { return unavailable(); }
  }
  const safePath = safeWebPath(url.pathname);
  if (safePath === null || !['GET', 'HEAD'].includes(request.method)) return missing();
  try {
    const response = await env.ASSETS.fetch(cleanAssetRequest(request, safePath));
    if (response.status !== 404) return response;
    await response.body?.cancel().catch(() => undefined);
    if (!isSpaWebPath(safePath)) return missing();
    const index = await env.ASSETS.fetch(cleanAssetRequest(request, '/'));
    if (index.status === 200 || index.status === 304) return index;
    await index.body?.cancel().catch(() => undefined);
    return missing();
  } catch { return missing(); }
}

export default { fetch: dispatch };
