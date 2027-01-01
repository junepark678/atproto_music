import type { Did, Handle } from '@atmusic/core/api-types';

export interface Session {
  did: Did;
  handle: Handle | null;
  username: string;
  csrfToken: string;
  status: 'active' | 'reauth_required';
  expiresAt: string;
}

export type SessionChangeKind = 'authenticated' | 'anonymous' | 'reauth_required' | 'signed_out';
export type SessionChangeListener = (session: Session | null, reauthRequired: boolean, kind: SessionChangeKind) => void;

export class SessionClient {
  #csrfToken: string | null = null;
  #current: Session | null = null;
  #published: Session | null = null;
  #reauthRequired = false;
  #onChange: SessionChangeListener;
  #listeners = new Set<SessionChangeListener>();
  #fetch: typeof fetch;
  #sessionReadGeneration = 0;
  #sessionReadPromise: Promise<Session | null> | null = null;
  #sessionRevision = 0;
  /** True from the moment the cookie may belong to another account until a read settles whose it is. */
  #unverified = false;

  constructor(options: { fetch?: typeof fetch; onChange?: SessionChangeListener } = {}) {
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#onChange = options.onChange ?? (() => undefined);
  }

  current(): Session | null {
    return this.#current;
  }
  sessionRevision(): number {
    return this.#sessionRevision;
  }
  subscribe(listener: SessionChangeListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async getSession(): Promise<Session | null> {
    if (this.#current !== null) return this.#current;
    if (this.#sessionReadPromise !== null) return this.#sessionReadPromise;
    return this.#startRead();
  }

  #startRead(): Promise<Session | null> {
    const read = this.#readSession(++this.#sessionReadGeneration).finally(() => {
      if (this.#sessionReadPromise === read) this.#sessionReadPromise = null;
    });
    this.#sessionReadPromise = read;
    return read;
  }

  /**
   * Check whose cookie this is after another tab may have changed it. Unlike
   * `refresh()`, the current session stays published while the read is in
   * flight and listeners hear only a change, so returning to an unchanged tab
   * keeps its drafts. `restart` discards a read that may predate the change.
   */
  async reconcile(options: { restart?: boolean } = {}): Promise<void> {
    if (this.#sessionReadPromise === null || options.restart) {
      this.#sessionRevision++;
      this.#unverified = true;
      void this.#startRead();
    }
    await this.#sessionReadPromise;
  }

  /** The check in flight, if any. */
  reconciling(): Promise<unknown> | null {
    return this.#unverified ? this.#sessionReadPromise : null;
  }

  /** The account the cookie belongs to. Rejects while that cannot be confirmed. */
  async verifiedDid(): Promise<Did | null> {
    if (this.#unverified) await this.reconcile();
    return this.#current?.did ?? null;
  }

  async #readSession(generation: number): Promise<Session | null> {
    const currentOrReplacement = (): Promise<Session | null> | Session | null =>
      this.#sessionReadPromise ?? this.#current;
    let response: Response;
    try {
      response = await this.#fetch('/api/v1/auth/session', { credentials: 'same-origin', cache: 'no-store' });
    } catch (error) {
      if (generation !== this.#sessionReadGeneration) return currentOrReplacement();
      throw error;
    }
    if (generation !== this.#sessionReadGeneration) return currentOrReplacement();
    if (response.status === 401) {
      // Only reconcile() reads with a session still published: that session has ended.
      const reauth = this.#reauthRequired || this.#current !== null;
      this.#set(null, reauth, reauth ? 'reauth_required' : 'anonymous');
      return null;
    }
    if (!response.ok) throw new Error(`Session request failed (${response.status})`);
    let value: Session;
    try {
      value = (await response.json()) as Session;
    } catch (error) {
      if (generation !== this.#sessionReadGeneration) return currentOrReplacement();
      throw error;
    }
    if (generation !== this.#sessionReadGeneration) return currentOrReplacement();
    if (
      !value ||
      typeof value.did !== 'string' ||
      (value.handle !== null && typeof value.handle !== 'string') ||
      typeof value.username !== 'string' ||
      typeof value.csrfToken !== 'string' ||
      (value.status !== 'active' && value.status !== 'reauth_required') ||
      typeof value.expiresAt !== 'string'
    )
      throw new Error('Invalid session response');
    if (this.#current !== null && sameSession(this.#current, value)) {
      this.#unverified = false;
      this.#current = value;
      return value;
    }
    this.#csrfToken = value.csrfToken;
    this.#set(
      value,
      value.status === 'reauth_required',
      value.status === 'reauth_required' ? 'reauth_required' : 'authenticated',
    );
    return value;
  }

  /** Discard the cached DTO and read the cookie session again, e.g. after OAuth in another tab. */
  async refresh(): Promise<Session | null> {
    this.#sessionReadGeneration++;
    this.#sessionReadPromise = null;
    this.#sessionRevision++;
    this.#current = null;
    this.#csrfToken = null;
    return this.getSession();
  }

  unauthorized(expectedRevision?: number): boolean {
    if (expectedRevision !== undefined && expectedRevision !== this.#sessionRevision) return false;
    this.#sessionReadGeneration++;
    this.#sessionReadPromise = null;
    this.#set(null, true, 'reauth_required');
    return true;
  }

  async mutate(path: string, init: RequestInit = {}, expectedDid: Did): Promise<Response> {
    if (this.#current === null) await this.getSession();
    const session = this.#current;
    const csrfToken = this.#csrfToken;
    if (session === null || csrfToken === null) throw new Error('Sign in to continue');
    if (session.did !== expectedDid) throw new SessionIdentityChangedError();
    if (session.status !== 'active' && path !== '/api/v1/auth/logout') throw new SessionReauthenticationRequiredError();
    const requestRevision = this.#sessionRevision;
    const headers = new Headers(init.headers);
    headers.set('X-CSRF-Token', csrfToken);
    const response = await this.#fetch(path, { ...init, headers, credentials: 'same-origin' });
    if (response.status === 401) this.unauthorized(requestRevision);
    return response;
  }

  async start(handle: string): Promise<string> {
    const response = await this.#fetch('/api/v1/auth/start', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle }),
    });
    if (!response.ok) throw new Error(`Sign-in could not be started (${response.status})`);
    const result = (await response.json()) as { authorizeUrl: string };
    if (typeof result.authorizeUrl !== 'string') throw new Error('Invalid sign-in response');
    return result.authorizeUrl;
  }

  async logout(): Promise<void> {
    const current = this.#current ?? (await this.getSession());
    if (current === null) throw new Error('Sign in to continue');
    const logoutCsrfToken = current.csrfToken;
    const response = await this.mutate(
      '/api/v1/auth/logout',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
      current.did,
    );
    if (!response.ok && response.status !== 401) throw new Error(`Sign out failed (${response.status})`);
    if (response.status === 401 || response.ok) {
      const isReplacementSession = (session: Session | null): boolean =>
        session !== null && (session.did !== current.did || session.csrfToken !== logoutCsrfToken);
      const newerCurrent = isReplacementSession(this.#current);
      const newerPublished = isReplacementSession(this.#published);
      this.#sessionReadGeneration++;
      this.#sessionReadPromise = null;
      if (!newerCurrent && !newerPublished) {
        // Clear the visible session immediately. A pending refresh may have
        // cleared #current without publishing; leaving the published session
        // in place would keep authenticated controls visible if reconciliation
        // then fails.
        this.#set(null, false, 'signed_out');
      }
      // Invalidate any read that started while logout was pending, then
      // reconcile the cookie. This matters when a refresh has cleared the
      // internal cache while the UI still publishes a newer account.
      try {
        await this.refresh();
      } catch {
        // The server accepted or rejected the old session; keep the local
        // state cleared (or the newer account preserved) until a later read.
      }
    }
  }

  #set(session: Session | null, reauth: boolean, kind: SessionChangeKind): void {
    if (!sameSession(this.#current, session) || this.#reauthRequired !== reauth) this.#sessionRevision++;
    this.#unverified = false;
    this.#current = session;
    this.#published = session;
    this.#csrfToken = session?.csrfToken ?? null;
    this.#reauthRequired = reauth;
    this.#onChange(session, reauth, kind);
    for (const listener of this.#listeners) listener(session, reauth, kind);
  }
}

function sameSession(a: Session | null, b: Session | null): boolean {
  return a?.did === b?.did && a?.csrfToken === b?.csrfToken && a?.status === b?.status;
}

/** A fixed, non-secret error used when a stale account view tries to write. */
export class SessionIdentityChangedError extends Error {
  constructor() {
    super('The signed-in account changed. Reload before continuing.');
    this.name = 'SessionIdentityChangedError';
  }
}

/** A fixed error used when an expired account attempts a mutation. */
export class SessionReauthenticationRequiredError extends Error {
  constructor() {
    super('Sign in again before making changes.');
    this.name = 'SessionReauthenticationRequiredError';
  }
}

let singleton: SessionClient | null = null;
export function sessionClient(): SessionClient {
  singleton ??= new SessionClient();
  return singleton;
}

/** Fetch API requests through the Node session boundary. */
export async function sessionFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  expectedDid?: Did,
): Promise<Response> {
  const client = sessionClient();
  const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    const check = client.reconciling();
    if (check !== null) await check.catch(() => undefined);
    const requestRevision = client.sessionRevision();
    const response = await globalThis.fetch(input, { ...init, credentials: 'same-origin' });
    if (response.status === 401) client.unauthorized(requestRevision);
    return response;
  }
  if (expectedDid === undefined) throw new Error('Account identity is required for a mutation');
  return client.mutate(input instanceof Request ? input.url : String(input), { ...init, method }, expectedDid);
}
