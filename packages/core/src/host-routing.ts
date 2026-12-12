/** Host-neutral dispatch classification shared by the Node host and Fetch hosts. */
export const ROUTER_PREFIXES = Object.freeze(['/api/', '/health/', '/oauth/', '/2.0/', '/1/', '/audioscrobbler/']);
export const ROUTER_EXACT_PATHS = Object.freeze(['/2.0']);

export function isRouterPath(pathname: string): boolean {
  return ROUTER_EXACT_PATHS.includes(pathname) || ROUTER_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export function isRootHandshake(method: string, url: URL): boolean {
  return (method === 'GET' || method === 'HEAD') && url.pathname === '/' && url.searchParams.get('hs') === 'true';
}

export function isInternalPath(pathname: string): boolean {
  return pathname === '/internal' || pathname.startsWith('/internal/');
}
