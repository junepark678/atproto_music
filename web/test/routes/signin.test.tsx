import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { App } from '../../src/app';
import { createDefaultServices, type ScreenServices, ServicesProvider } from '../../src/components/services';
import type { Session } from '../../src/session/client';
import { createAppState, setSession } from '../../src/state/store';
import { DID, example, mountOwned, ownTest, SESSION } from './support';

function services(
  signIn: (handle: string) => Promise<void>,
  reauthenticate?: (handle: string) => Promise<void>,
): ScreenServices {
  return {
    clock: { nowMs: () => Date.parse('2026-01-15T12:00:00Z') },
    random: { bytes: (n) => new Uint8Array(n), float: () => 0 },
    ticker: { every: () => () => undefined },
    session: async () => ({ signIn, signOut: async () => undefined, expiry: async () => null }),
    reauthenticate,
    outbox: async () => {
      throw new Error('not used');
    },
    closeOutbox: async () => undefined,
  };
}

const roots = new Map<HTMLElement, () => void>();
function appRoot(signal: AbortSignal): HTMLDivElement {
  const root = document.createElement('div');
  const onAbort = () => cleanupRoot(root);
  roots.set(root, () => signal.removeEventListener('abort', onAbort));
  signal.addEventListener('abort', onAbort, { once: true });
  document.body.append(root);
  return root;
}
function cleanupRoot(root: HTMLElement): void {
  const detachAbort = roots.get(root);
  if (detachAbort === undefined) return;
  roots.delete(root);
  detachAbort();
  try {
    render(null, root);
  } finally {
    root.remove();
  }
}
afterEach(() => {
  for (const root of roots.keys()) cleanupRoot(root);
  vi.unstubAllGlobals();
});

async function settleRouteImport(): Promise<void> {
  // AppRouter loads the screen through import.meta.glob and preact-iso's lazy().
  // Wait for Vite's tracked dynamic import, then let Preact commit its render.
  await vi.dynamicImportSettled();
  await act(async () => undefined);
}

/** Mounts `path` with every profile response held until the test releases it. */
function mountWithHeldProfiles(signal: AbortSignal, path: string) {
  const held: Array<(handle: string | null) => Promise<void>> = [];
  const app = mountOwned(ownTest(signal), path, async (input) => {
    if (!new URL(String(input), 'https://music.test').pathname.endsWith('/profile')) return undefined;
    return new Promise<Response>((resolve) => {
      held.push(async (handle) => {
        resolve(Response.json({ ...example<Record<string, unknown>>('profile'), did: DID, handle }));
        await new Promise((done) => setTimeout(done, 20));
      });
    });
  });
  return { ...app, held, main: () => app.root.querySelector('main')?.textContent };
}

describe('web/test/routes/signin.test.tsx', () => {
  it('ignores a delayed profile response from an earlier session of the same account', async ({ signal }) => {
    const { root, state, held, main, cleanup } = mountWithHeldProfiles(signal, '/signin');
    setSession(state, { ...SESSION, handle: null });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    setSession(state, { ...SESSION, handle: null, csrfToken: 'csrf-refreshed' });
    await vi.waitFor(() => expect(held).toHaveLength(2));
    await held[1]!(null);
    expect(main()).toContain('You are signed in as your account');
    await held[0]!('former.test');
    expect(main()).toContain('You are signed in as your account');
    expect(root.textContent).not.toContain('former.test');
    expect(state.handle.value).toBeNull();
    cleanup();
  });

  it('shows the handle of the session while the new account has no profile yet', async ({ signal }) => {
    let reads = 0;
    let status = 404;
    const { root, state, cleanup } = mountOwned(ownTest(signal), '/feed', async (input) => {
      if (!new URL(String(input), 'https://music.test').pathname.endsWith('/profile')) return undefined;
      reads++;
      const code = status === 404 ? 'not_found' : 'not_ready';
      return Response.json({ error: { code, message: 'missing', requestId: 'r1' } }, { status });
    });
    setSession(state, { ...SESSION, handle: 'alice.test' });
    await vi.waitFor(() => expect(reads).toBe(1));
    await new Promise((done) => setTimeout(done, 20));
    const shell = () => root.querySelector('.session-identity')?.textContent;
    expect(shell()).toContain('@alice.test');

    // Renamed and signed in again while the profile cannot be read.
    status = 503;
    setSession(state, { ...SESSION, handle: 'renamed.test', csrfToken: 'csrf-renamed' });
    await vi.waitFor(() => expect(reads).toBe(2));
    await new Promise((done) => setTimeout(done, 20));
    expect(shell()).toContain('@renamed.test');
    expect(shell()).not.toContain('alice.test');
    setSession(state, { ...SESSION, handle: null, csrfToken: 'csrf-unverified' });
    await vi.waitFor(() => expect(reads).toBe(3));
    await new Promise((done) => setTimeout(done, 20));
    expect(shell()).toContain('your account');
    expect(root.textContent).not.toContain('did:');
    cleanup();
  });

  it('keeps the newest verified handle when profile reads of one session settle out of order', async ({ signal }) => {
    const { root, state, held, cleanup } = mountWithHeldProfiles(signal, `/u/${DID}`);
    setSession(state, { ...SESSION, handle: null });
    // The profile screen and the identity hook each read the profile.
    await vi.waitFor(() => expect(held).toHaveLength(2));
    await held[1]!('current.test');
    expect(root.querySelector('.session-identity')?.textContent).toContain('@current.test');
    await held[0]!('former.test');
    expect(root.querySelector('.session-identity')?.textContent).toContain('@current.test');
    expect(state.handle.value).toBe('current.test');
    cleanup();
  });

  it('reauthenticates in a separate window so the signed-out tab can keep its in-memory draft', async ({ signal }) => {
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL('https://music.test/signin');
    const signIn = vi.fn(async () => undefined);
    const reauthenticate = vi.fn(async () => undefined);
    const state = createAppState();
    state.reauthRequired.value = true;
    const root = appRoot(signal);
    render(
      <ServicesProvider value={services(signIn, reauthenticate)}>
        <App state={state} loadMetaOnMount={false} />
      </ServicesProvider>,
      root,
    );
    try {
      // The behavioral cases also work when a previous case has warmed this route.
      await settleRouteImport();
      expect(root.querySelector('form')).not.toBeNull();
      expect(root.textContent).toContain('Your previous session has ended');
      const input = root.querySelector<HTMLInputElement>('[name="handle"]')!;
      input.value = 'alice.test';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(reauthenticate).toHaveBeenCalledWith('alice.test', expect.any(AbortSignal)));
      expect(signIn).not.toHaveBeenCalled();
      expect(root.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
      window.dispatchEvent(new Event('focus'));
      await vi.waitFor(() =>
        expect(root.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false),
      );
    } finally {
      cleanupRoot(root);
    }
  });

  it('keeps the sign-in retry form visible for a reauth_required server session', async ({ signal }) => {
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL('https://music.test/signin');
    const reauthenticate = vi.fn(async () => undefined);
    const api = new ApiClient({ fetch: async () => new Response(null, { status: 404 }) });
    const state = createAppState({ api });
    setSession(
      state,
      {
        did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
        handle: null,
        username: 'alice',
        csrfToken: 'csrf-123',
        status: 'reauth_required',
        expiresAt: '2026-12-01T00:00:00Z',
      } satisfies Session,
      null,
      { reauthRequired: true },
    );
    const root = appRoot(signal);
    render(
      <ServicesProvider
        value={services(
          vi.fn(async () => undefined),
          reauthenticate,
        )}
      >
        <App state={state} loadMetaOnMount={false} />
      </ServicesProvider>,
      root,
    );
    try {
      await settleRouteImport();
      expect(root.querySelector('form')).not.toBeNull();
      expect(root.textContent).toContain('Your previous session has ended');
      expect(root.textContent).not.toContain('You are signed in as');
      root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(reauthenticate).toHaveBeenCalled());
    } finally {
      cleanupRoot(root);
    }
  });

  it('opens the reauthentication popup synchronously before requesting the authorize URL', async () => {
    const replace = vi.fn();
    const close = vi.fn();
    const popup = {
      location: { replace },
      sessionStorage: { setItem: vi.fn() },
      close,
    } as unknown as Window;
    const open = vi.spyOn(window, 'open').mockReturnValue(popup);
    let finishFetch!: (response: Response) => void;
    const fetcher = vi.fn(
      (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          finishFetch = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetcher);

    const result = createDefaultServices().reauthenticate!('alice.test');
    expect(open).toHaveBeenCalledWith('about:blank', '_blank', 'popup,width=520,height=720');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe('/api/v1/auth/start');
    finishFetch(Response.json({ authorizeUrl: 'https://issuer.test/authorize?request_uri=opaque' }));
    await result;
    expect(replace).toHaveBeenCalledWith('https://issuer.test/authorize?request_uri=opaque');
    expect(popup.sessionStorage.setItem).toHaveBeenCalledWith('atmusic:reauth-popup', '1');
  });

  it('shows fixed recovery text for callback errors and never renders a code or token', async ({ signal }) => {
    for (const [error, text] of [
      ['denied', 'Authorization was cancelled.'],
      ['expired', 'This sign-in request expired, was already used or started in another browser.'],
      ['mismatch', 'Your account provider did not confirm the handle you entered.'],
      ['not_allowed', 'This account is not allowed to sign in here.'],
      ['provider', 'Your account provider could not complete the sign-in.'],
      ['secret-error', 'Sign-in did not complete. Check your handle and try again.'],
      ['constructor', 'Sign-in did not complete. Check your handle and try again.'],
    ]) {
      (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
        `https://music.test/signin?error=${error}&code=secret-code&token=secret-token`,
      );
      const signIn = vi.fn(async () => undefined);
      const root = appRoot(signal);
      render(
        <ServicesProvider value={services(signIn)}>
          <App state={createAppState()} loadMetaOnMount={false} />
        </ServicesProvider>,
        root,
      );
      try {
        await settleRouteImport();
        expect(root.querySelector('[role="alert"]')?.textContent, error).toContain(text);
        expect(root.innerHTML).not.toMatch(/secret-/);
        expect(root.querySelector('button')?.textContent).toBe('Try again');
        root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await vi.waitFor(() => expect(signIn, error).toHaveBeenCalledTimes(1));
      } finally {
        cleanupRoot(root);
      }
    }
  });

  it('a refused start tells an unknown handle from a lookup that failed, and lets the user try again', async ({
    signal,
  }) => {
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL('https://music.test/signin');
    const answers: Array<[number, string, string, 'true' | null]> = [
      [422, 'validation_failed', 'This handle could not be matched to an account. Check the spelling', 'true'],
      [502, 'oauth_upstream', 'Your account or its provider could not be checked right now.', null],
      [403, 'signin_not_allowed', 'This account is not allowed to sign in here.', null],
      [403, 'csrf_failed', 'This page could not start the sign-in. Reload it and try again.', null],
      [403, 'secret', 'Check the handle and try again.', null],
      [429, 'rate_limited', 'Too many sign-in attempts.', null],
      [500, 'secret', 'Check the handle and try again.', null],
    ];
    let starts = 0;
    vi.stubGlobal('fetch', async () => {
      const [status, code] = answers[starts++]!;
      return Response.json({ error: { code, message: 'secret text' } }, { status });
    });
    const root = appRoot(signal);
    render(
      <ServicesProvider value={createDefaultServices()}>
        <App state={createAppState()} loadMetaOnMount={false} />
      </ServicesProvider>,
      root,
    );
    try {
      await settleRouteImport();
      for (const [index, [status, code, text, invalid]] of answers.entries()) {
        root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await vi.waitFor(() => expect(starts).toBe(index + 1));
        await vi.waitFor(() =>
          expect(root.querySelector('[role="alert"]')?.textContent, `${status} ${code}`).toContain(text),
        );
        expect(root.querySelector('[name="handle"]')?.getAttribute('aria-invalid'), String(status)).toBe(invalid);
        expect(root.textContent).not.toContain('secret');
      }
    } finally {
      cleanupRoot(root);
    }
  });
});
