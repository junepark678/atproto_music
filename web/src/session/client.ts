import { type Did, type Handle, SESSION_DID_HEADER } from '@atmusic/core/api-types';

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
  #current: Session | null = null;
  #reauthRequired = false;
  #onChange: SessionChangeListener;
  #listeners = new Set<SessionChangeListener>();
  #fetch: typeof fetch;
  #generation = 0;
  /** The latest read or the change that overtook it. Superseded reads settle with it, failure included. */
  #latest: Promise<Session | null> = Promise.resolve(null);
  #reading = false;

  constructor(options: { fetch?: typeof fetch; onChange?: SessionChangeListener } = {}) {
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#onChange = options.onChange ?? (() => undefined);
  }

  current(): Session | null {
    return this.#current;
  }
  subscribe(listener: SessionChangeListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async getSession(): Promise<Session | null> {
    return this.#current ?? this.refresh({ join: true });
  }

  /**
   * Read the cookie session again, e.g. after another tab may have changed it.
   * The current session stays published meanwhile and listeners hear only a
   * change, so an unchanged tab keeps its drafts. `join` accepts a read that is
   * already in flight and may predate the change.
   */
  refresh(options: { join?: boolean } = {}): Promise<Session | null> {
    if (!options.join || !this.#reading) {
      this.#reading = true;
      this.#latest = this.#read(++this.#generation);
    }
    return this.#latest;
  }

  async #read(generation: number): Promise<Session | null> {
    let value: Session | null = null;
    try {
      value = await this.#fetchSession();
    } catch (error) {
      if (generation === this.#generation) {
        this.#reading = false;
        throw error;
      }
    }
    if (generation !== this.#generation) return this.#latest;
    if (value !== null && sameSession(this.#current, value)) {
      this.#reading = false;
      this.#current = value;
    } else {
      // A session that was published until now has ended.
      const reauth = value === null ? this.#reauthRequired || this.#current !== null : value.status !== 'active';
      this.#set(value, reauth, reauth ? 'reauth_required' : value === null ? 'anonymous' : 'authenticated');
    }
    return value;
  }

  async #fetchSession(): Promise<Session | null> {
    const response = await this.#fetch('/api/v1/auth/session', { credentials: 'same-origin', cache: 'no-store' });
    if (response.status === 401) return null;
    if (!response.ok) throw new Error(`Session request failed (${response.status})`);
    const value = (await response.json()) as Session;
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
    return value;
  }

  /** The session that sent a refused request has ended. One that replaced it since is left alone. */
  unauthorized(sender: Session | null = this.#current): void {
    if (sender?.csrfToken !== this.#current?.csrfToken) return;
    const reading = this.#reading;
    this.#set(null, true, 'reauth_required');
    // The overtaken read may have been about to find a replacement.
    if (reading) this.refresh().catch(() => undefined);
  }

  /**
   * Every request that may carry the session cookie, sent at once or not at
   * all. With `did` it is private: that account must be signed in, and the
   * server must name it in the answer. An answer for any other account is
   * discarded and the session read again before the caller hears of it.
   */
  async request(path: string, init: RequestInit = {}, did?: Did): Promise<Response> {
    const sender = this.#current;
    if (did !== undefined && sender?.did !== did) throw new SessionIdentityChangedError();
    const response = await this.#fetch(path, { ...init, credentials: 'same-origin' });
    if (response.status === 401) {
      this.unauthorized(sender);
      return response;
    }
    const owner = response.headers.get(SESSION_DID_HEADER);
    // A failure that never reached the session check, such as a 502, names nobody and holds no account data.
    if (owner === null && (did === undefined || !response.ok)) return response;
    // A public read may start before the first session read has settled.
    if (owner !== null && owner === (sender ?? (await this.getSession()))?.did) return response;
    await this.refresh().catch(() => undefined);
    throw new SessionIdentityChangedError();
  }

  async mutate(path: string, init: RequestInit = {}, expectedDid: Did): Promise<Response> {
    const session = this.#current;
    if (session === null) throw new Error('Sign in to continue');
    if (session.did === expectedDid && session.status !== 'active' && path !== '/api/v1/auth/logout')
      throw new SessionReauthenticationRequiredError();
    const headers = new Headers(init.headers);
    // Derived from the session cookie, so the server refuses the write if another session has replaced this one.
    headers.set('X-CSRF-Token', session.csrfToken);
    return this.request(path, { ...init, headers }, expectedDid);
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
    const ending = this.#current ?? (await this.getSession());
    if (ending === null) throw new Error('Sign in to continue');
    const response = await this.mutate(
      '/api/v1/auth/logout',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
      ending.did,
    );
    if (!response.ok && response.status !== 401) throw new Error(`Sign out failed (${response.status})`);
    // A replacement session keeps its own state until the read below settles.
    if (this.#current === null || this.#current.csrfToken === ending.csrfToken) this.#set(null, false, 'signed_out');
    // The answer may have removed the replacement's cookie too, which is a sign-out and not an expiry.
    this.#current = null;
    await this.refresh().catch(() => undefined);
  }

  #set(session: Session | null, reauth: boolean, kind: SessionChangeKind): void {
    this.#generation++;
    this.#reading = false;
    this.#latest = Promise.resolve(session);
    this.#current = session;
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

/** Fetch API requests through the Node session boundary. A private read names the account it is for. */
export async function sessionFetch(path: string, init: RequestInit = {}, did?: Did): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return sessionClient().request(path, init, did);
  if (did === undefined) throw new Error('Account identity is required for a mutation');
  return sessionClient().mutate(path, { ...init, method }, did);
}
