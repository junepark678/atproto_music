import { type Did, type Handle, SESSION_DID_HEADER } from '@atmusic/core/api-types';
import { computed, type ReadonlySignal, signal } from '@preact/signals';
import { type RefusedError, refused } from '../api/refused';
import { type Deferred, deferred } from '../deferred';

export interface Session {
  did: Did;
  handle: Handle | null;
  username: string;
  csrfToken: string;
  status: 'active' | 'reauth_required';
  expiresAt: string;
}

export type SessionChangeKind = 'authenticated' | 'anonymous' | 'reauth_required' | 'signed_out';
/** Private content shows only while 'open': the session is being checked, or the check failed. */
export type SessionLock = 'open' | 'checking' | 'failed';
export type SessionChangeListener = (session: Session | null, reauthRequired: boolean, kind: SessionChangeKind) => void;

const LOGOUT = '/api/v1/auth/logout';
const CONNECTION = '/api/v1/account/connection';
/** What an account that has to sign in again may still do. */
const ENDS_SESSION: ReadonlySet<string> = new Set([LOGOUT, CONNECTION]);

export class SessionClient {
  #current: Session | null = null;
  #reauthRequired = false;
  #onChange: SessionChangeListener;
  #listeners = new Set<SessionChangeListener>();
  #fetch: typeof fetch;
  /** 'asked': the published session is being checked, with its content in sight. */
  #trust = signal<SessionLock | 'asked'>('open');
  readonly lock = computed<SessionLock>(() => (this.#trust.value === 'asked' ? 'open' : this.#trust.value));
  /** False from the start of a check of the published session until one succeeds. */
  readonly confirmed = computed(() => this.#trust.value === 'open');
  #epoch = signal(0);
  /** Moves when what a screen has read or asked for may be out of date: on a return to the tab, and when a check replaced a session. */
  readonly epoch: ReadonlySignal<number> = this.#epoch;
  /** The open check. Reads that overtake one another share it, and only the newest settles it. */
  #check: Deferred<Session | null> | null = null;
  #reads = 0;
  #changes = 0;
  /** The last session published, kept after it ended. */
  #known: Session | null = null;
  /** The session whose refused answer started the read in flight. */
  #doubted: Session | null = null;
  /** Set by a sign-out until the next read settles: finding no session then is no expiry. */
  #signingOut = false;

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

  /** The answer of the open check if there is one, then the published session, then a new read. */
  async getSession(): Promise<Session | null> {
    return this.#check?.promise ?? this.#current ?? this.refresh();
  }

  /**
   * Read the cookie session again, e.g. after another tab may have changed it.
   * The current session stays published meanwhile and listeners hear only a
   * change, so an unchanged tab keeps its drafts. `hide` locks private content
   * until a read succeeds. A failed read locks it in any case.
   */
  refresh(options: { hide?: boolean } = {}): Promise<Session | null> {
    if (options.hide) this.#hide();
    else if (this.#current !== null && this.#trust.value === 'open') this.#trust.value = 'asked';
    this.#check ??= deferred();
    this.#doubted = null;
    void this.#read(++this.#reads);
    return this.#check.promise;
  }

  /** The user is back: check the session. The screens catch up once it is confirmed, and at once without one. */
  returned(options: { hide: boolean }): Promise<Session | null> {
    this.#epoch.value++;
    return this.refresh(options);
  }

  #hide(): void {
    if (this.#current !== null) this.#trust.value = 'checking';
  }

  async #read(read: number): Promise<void> {
    let value: Session | null = null;
    let failure: { error: unknown } | null = null;
    try {
      value = await this.#fetchSession();
    } catch (error) {
      failure = { error };
    }
    const check = this.#check;
    if (check === null || read !== this.#reads) return;
    this.#check = null;
    if (failure !== null) {
      if (this.#current !== null) this.#trust.value = 'failed';
      check.reject(failure.error);
      return;
    }
    check.resolve(value);
    const before = this.#current;
    if (value !== null && sameSession(before, value)) {
      this.#signingOut = false;
      this.#current = value;
      this.#trust.value = 'open';
    } else {
      // A session that was published until now has ended.
      const reauth =
        value === null ? !this.#signingOut && (this.#reauthRequired || before !== null) : value.status !== 'active';
      this.#publish(value, reauth, reauth ? 'reauth_required' : value === null ? 'anonymous' : 'authenticated');
      if (before !== null) this.#epoch.value++;
    }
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
    this.#end(true, 'reauth_required');
  }

  /**
   * Another tab signed out of the session with this token, which may have
   * looked like an expiry here. Says whether that started a new read.
   */
  signedOutElsewhere(csrfToken: string): boolean {
    return this.#known?.csrfToken === csrfToken && this.#end(false, 'signed_out');
  }

  /** Another tab removed this server's access to `did`, which ended every session of that account. */
  accessRemovedElsewhere(did: Did): boolean {
    return this.#known?.did === did && this.#end(false, 'signed_out');
  }

  /** A read that is out may still name the ended session, so whoever waits for it gets the answer of a new one. */
  #end(reauth: boolean, kind: SessionChangeKind): boolean {
    this.#publish(null, reauth, kind);
    if (this.#check === null) return false;
    this.refresh().catch(() => undefined);
    return true;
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
    const readsBefore = this.#reads;
    const response = await this.#fetch(path, { ...init, credentials: 'same-origin' });
    if (response.status === 401) {
      this.unauthorized(sender);
      return response;
    }
    const owner = response.headers.get(SESSION_DID_HEADER);
    // A failure that never reached the session check, such as a 502, names nobody and holds no account data.
    if (owner === null && (did === undefined || !response.ok)) return response;
    // A public read may start before the first session read has settled.
    if (owner !== null && owner === (sender ?? this.#current ?? (await this.getSession()))?.did) return response;
    await this.#reconcile(sender, readsBefore).catch(() => undefined);
    throw new SessionIdentityChangedError();
  }

  /** One read answers every refused answer to requests sent before it, or by the session it was started for. */
  async #reconcile(sender: Session | null, readsBefore: number): Promise<void> {
    const asked = this.#reads > readsBefore || (this.#check !== null && this.#doubted === sender);
    if (!asked) {
      void this.refresh({ hide: true });
      this.#doubted = sender;
    } else if (this.#check !== null) this.#hide();
    await this.#check?.promise;
  }

  /** Waits for the newest session check, and sends nothing if it fails or finds another session. */
  async mutate(path: string, init: RequestInit = {}, expectedDid: Did): Promise<Response> {
    const changes = this.#changes;
    try {
      while (this.#check !== null) await this.#check.promise;
    } catch {
      throw new SessionCheckFailedError();
    }
    if (this.#trust.value === 'failed') throw new SessionCheckFailedError();
    const session = this.#current;
    if (session === null) throw new Error('Sign in to continue');
    if (session.did === expectedDid && session.status !== 'active' && !ENDS_SESSION.has(path))
      throw new SessionReauthenticationRequiredError();
    if (changes !== this.#changes) throw new SessionIdentityChangedError();
    const headers = new Headers(init.headers);
    // Derived from the session cookie, so the server refuses the write if another session has replaced this one.
    headers.set('X-CSRF-Token', session.csrfToken);
    return this.request(path, { ...init, headers }, expectedDid);
  }

  async start(handle: string, signal?: AbortSignal): Promise<string> {
    const response = await this.#fetch('/api/v1/auth/start', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle }),
      signal,
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
      const code = body?.error?.code;
      throw new SignInStartError(response.status, typeof code === 'string' ? code : null);
    }
    const result = (await response.json()) as { authorizeUrl: string };
    if (typeof result.authorizeUrl !== 'string') throw new Error('Invalid sign-in response');
    signal?.throwIfAborted();
    return result.authorizeUrl;
  }

  /** `onEnded` hears of the confirmed sign-out before the cookie is read again. */
  async logout(onEnded: (ended: Session) => void = () => undefined): Promise<void> {
    const ending = this.#current ?? (await this.getSession());
    if (ending === null) throw new Error('Sign in to continue');
    const response = await this.mutate(
      LOGOUT,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
      ending.did,
    );
    if (!response.ok && response.status !== 401) throw await refused('Sign out failed', response);
    await this.#ended(ending, onEnded);
  }

  /**
   * Removes this server's access to `did`, and with it every session of that
   * account. False when the server no longer knew this session, which then only
   * ends here. `onEnded` is as for `logout`.
   */
  async removeAccess(did: Did, onEnded: (ended: Session) => void = () => undefined): Promise<boolean> {
    const send = () => this.mutate(CONNECTION, { method: 'DELETE' }, did);
    let ending = this.#current;
    let response = await send();
    let refusal = await refusalOf(response);
    if (refusal?.code === 'csrf_failed') {
      // Another session of the same account has replaced this one, so its token is asked for once.
      await this.refresh().catch(() => undefined);
      ending = this.#current;
      response = await send();
      refusal = await refusalOf(response);
    }
    if (refusal !== null) throw refusal;
    if (ending !== null) await this.#ended(ending, onEnded);
    return response.ok;
  }

  async #ended(ending: Session, onEnded: (ended: Session) => void): Promise<void> {
    // A replacement session keeps its own state until the read below settles.
    if (this.#current === null || this.#current.csrfToken === ending.csrfToken)
      this.#publish(null, false, 'signed_out');
    onEnded(ending);
    // The answer may have removed the replacement's cookie too.
    this.#signingOut = true;
    await this.refresh({ hide: true }).catch(() => undefined);
  }

  /** Leaves an open check to its newest read. */
  #publish(session: Session | null, reauth: boolean, kind: SessionChangeKind): void {
    this.#changes++;
    this.#signingOut = false;
    this.#current = session;
    this.#known = session ?? this.#known;
    this.#reauthRequired = reauth;
    this.#onChange(session, reauth, kind);
    for (const listener of this.#listeners) listener(session, reauth, kind);
    this.#trust.value = 'open';
  }
}

/** Null for an answer after which the session is over: it was ended, or the server no longer knew it. */
async function refusalOf(response: Response): Promise<RefusedError | null> {
  return response.ok || response.status === 401 ? null : refused('Access removal failed', response);
}

function sameSession(a: Session | null, b: Session | null): boolean {
  return a?.did === b?.did && a?.csrfToken === b?.csrfToken && a?.status === b?.status;
}

/** POST /api/v1/auth/start refused the sign-in. */
export class SignInStartError extends Error {
  constructor(
    readonly status: number,
    /** The server's error code, when it sent one. */
    readonly code: string | null,
  ) {
    super(`Sign-in could not be started (${status})`);
    this.name = 'SignInStartError';
  }
}

/** A fixed, non-secret error used when a stale account view tries to write. */
export class SessionIdentityChangedError extends Error {
  constructor() {
    super('The signed-in account changed. Reload before continuing.');
    this.name = 'SessionIdentityChangedError';
  }
}

/** A write that waited for a session check, which failed. */
export class SessionCheckFailedError extends Error {
  constructor() {
    super('Your sign-in could not be checked, so nothing was sent. Try again.');
    this.name = 'SessionCheckFailedError';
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
