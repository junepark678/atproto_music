import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import LastfmAuthorize from '../../src/routes/lastfm-authorize';
import SettingsCredentials from '../../src/routes/settings-credentials';
import SettingsImports from '../../src/routes/settings-imports';
import SettingsLinks from '../../src/routes/settings-links';
import { type Session, sessionClient } from '../../src/session/client';
import { listenForSessionReady } from '../../src/session/reauth-channel';
import { AppStateContext, createAppState, setSession } from '../../src/state/store';

const session: Session = {
  did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
  handle: 'alice.test',
  username: 'alice',
  csrfToken: 'csrf',
  status: 'active',
  expiresAt: '2026-12-01T00:00:00Z',
};
const credentials = { appPasswords: [], listenbrainzTokens: [], lastfmApps: [], lastfmSessions: [] };
function mount(
  Component: typeof SettingsCredentials | typeof SettingsImports | typeof SettingsLinks | typeof LastfmAuthorize,
  currentSession: Session = session,
) {
  const state = createAppState();
  setSession(state, currentSession, null, { reauthRequired: currentSession.status === 'reauth_required' });
  const root = document.createElement('div');
  render(
    <AppStateContext.Provider value={state}>
      <Component />
    </AppStateContext.Provider>,
    root,
  );
  return root;
}
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('creates an app password and keeps its one-time secret in the screen only', async () => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/auth/session') return Response.json(session);
    if (path === '/api/v1/account/credentials') return Response.json(credentials);
    if (path === '/api/v1/account/app-passwords')
      return Response.json(
        { id: 'pw-1', label: 'desktop', password: 'ABCD-EFGH', createdAt: '2026-01-01T00:00:00Z' },
        { status: 201 },
      );
    throw new Error(`unexpected request ${init.method ?? 'GET'} ${path}`);
  });
  const root = mount(SettingsCredentials);
  await vi.waitFor(() => expect(root.textContent).toContain('Create app password'));
  const input = root.querySelector<HTMLInputElement>('#credential-label')!;
  input.value = 'desktop';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await vi.waitFor(() => expect(input.value).toBe('desktop'));
  root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => {
    expect(root.textContent).toContain('Save this secret now');
    expect(root.querySelector<HTMLInputElement>('input[readonly]')?.value).toBe('ABCD-EFGH');
  });
  expect(location.href).not.toContain('ABCD-EFGH');
  await act(() => render(null, root));
});

it('cancels an import through the authenticated route and refreshes to the cancelled server state', async () => {
  let stateName: 'fetching' | 'cancelled' = 'fetching';
  let releaseCancel!: (response: Response) => void;
  const cancelResponse = new Promise<Response>((resolve) => {
    releaseCancel = resolve;
  });
  const requests: { path: string; method: string; csrf: string | null; idempotency: string | null }[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'https://music.test');
    const method = (init.method ?? 'GET').toUpperCase();
    requests.push({
      path: url.pathname,
      method,
      csrf: new Headers(init.headers).get('X-CSRF-Token'),
      idempotency: new Headers(init.headers).get('Idempotency-Key'),
    });
    if (url.pathname === '/api/v1/auth/session') return Response.json(session);
    if (url.pathname === '/api/v1/imports' && method === 'GET')
      return Response.json({
        items: [
          {
            id: 'job-cancel',
            source: 'lastfm_api',
            remoteUser: 'alice',
            state: stateName,
            fetched: 3,
            staged: 3,
            duplicates: 0,
            invalid: 0,
            written: 0,
            failed: 0,
            etaSeconds: stateName === 'cancelled' ? null : 10,
            error: null,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
      });
    if (url.pathname === '/api/v1/imports/job-cancel/cancel' && method === 'POST') {
      expect(init.headers && new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf');
      stateName = 'cancelled';
      return cancelResponse;
    }
    throw new Error(`unexpected request ${method} ${url.pathname}`);
  });
  const root = mount(SettingsImports);
  await vi.waitFor(() =>
    expect([...root.querySelectorAll('button')].some((button) => button.textContent === 'Cancel import')).toBe(true),
  );
  const cancel = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === 'Cancel import',
  )!;
  cancel.click();
  await vi.waitFor(() => expect(requests.some((request) => request.path.endsWith('/cancel'))).toBe(true));
  expect(cancel.disabled).toBe(true);
  releaseCancel(
    Response.json({
      id: 'job-cancel',
      source: 'lastfm_api',
      remoteUser: 'alice',
      state: 'cancelled',
      fetched: 3,
      staged: 3,
      duplicates: 0,
      invalid: 0,
      written: 0,
      failed: 0,
      etaSeconds: null,
      error: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }),
  );
  await vi.waitFor(() => expect(root.textContent).toContain('cancelled'));
  expect(root.querySelector('[role="status"][aria-live="polite"]')?.textContent).toContain('cancelled');
  expect(requests).toContainEqual({
    path: '/api/v1/imports/job-cancel/cancel',
    method: 'POST',
    csrf: 'csrf',
    idempotency: null,
  });
  expect(requests.filter((request) => request.path.endsWith('/cancel'))).toHaveLength(1);
  expect(
    requests.filter((request) => request.path === '/api/v1/imports' && request.method === 'GET').length,
  ).toBeGreaterThanOrEqual(2);
  await act(() => render(null, root));
});

it('starts a history import and shows its progress state', async () => {
  let poll: object = { items: [] };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/imports' && init.method === 'POST')
      return Response.json(
        {
          id: 'job-1',
          source: 'lastfm_api',
          remoteUser: 'alice',
          state: 'fetching',
          fetched: 10,
          staged: 10,
          duplicates: 1,
          invalid: 0,
          written: 5,
          failed: 0,
          etaSeconds: 60,
          error: null,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
        { status: 202 },
      );
    if (path === '/api/v1/imports' && init.method === 'GET') return Response.json(poll);
    if (path === '/api/v1/auth/session') return Response.json(session);
    throw new Error(`unexpected request ${init.method ?? 'GET'} ${path}`);
  });
  const root = mount(SettingsImports);
  await vi.waitFor(() => expect(root.textContent).toContain('Start import'));
  const username = root.querySelector<HTMLInputElement>('#import-username')!;
  username.value = 'alice';
  username.dispatchEvent(new Event('input', { bubbles: true }));
  root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  poll = {
    items: [
      {
        id: 'job-1',
        source: 'lastfm_api',
        remoteUser: 'alice',
        state: 'fetching',
        fetched: 10,
        staged: 10,
        duplicates: 1,
        invalid: 0,
        written: 5,
        failed: 0,
        etaSeconds: 60,
        error: null,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ],
  };
  await vi.waitFor(() => expect(root.textContent).toContain('Estimated time remaining'));
  expect(root.querySelector('progress')).not.toBeNull();
  await act(() => render(null, root));
});

it('never fetches imports when a signed-out visitor returns to the tab', async () => {
  const fetch = vi.fn(async () => Response.json({ items: [] }));
  vi.stubGlobal('fetch', fetch);
  const root = document.createElement('div');
  await act(() => {
    render(
      <AppStateContext.Provider value={createAppState()}>
        <SettingsImports />
      </AppStateContext.Provider>,
      root,
    );
  });
  expect(root.textContent).toContain('Sign in to import');
  document.dispatchEvent(new Event('visibilitychange'));
  await act(() => render(null, root));
  expect(fetch).not.toHaveBeenCalled();
});

it('pauses hidden import polling and catches up once when the tab becomes visible', async () => {
  let hidden = true;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  let reads = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/imports') {
      reads += 1;
      return Response.json({ items: [] });
    }
    if (path === '/api/v1/auth/session') return Response.json(session);
    throw new Error(`unexpected request GET ${path}`);
  });
  const root = mount(SettingsImports);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(reads).toBe(0);
  hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(reads).toBe(1));
  await act(() => render(null, root));
  delete (document as { hidden?: boolean }).hidden;
});

it('ignores a late import list response after the signed-in owner changes', async () => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/imports') {
      reads += 1;
      return reads === 1 ? pending : Response.json({ items: [] });
    }
    throw new Error(`unexpected request GET ${path}`);
  });
  const state = createAppState();
  setSession(state, session);
  const root = document.createElement('div');
  const draw = () =>
    render(
      <AppStateContext.Provider value={state}>
        <SettingsImports />
      </AppStateContext.Provider>,
      root,
    );
  draw();
  await vi.waitFor(() => expect(reads).toBe(1));
  setSession(state, { ...session, did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' });
  draw();
  await vi.waitFor(() => expect(reads).toBe(2));
  release(Response.json({ items: [{ id: 'old-job', remoteUser: 'stale', source: 'lastfm_api', state: 'failed' }] }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(root.textContent).not.toContain('stale');
  await act(() => render(null, root));
});

const importJob = (remoteUser: string, state: string) => ({
  id: `job-${remoteUser}`,
  source: 'lastfm_api',
  remoteUser,
  state,
  fetched: 3,
  staged: 3,
  duplicates: 0,
  invalid: 0,
  written: 0,
  failed: 0,
  etaSeconds: null,
  error: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
});
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));

/** The imports page with every list read and import POST held until the test answers it. */
function importsHarness() {
  let hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const reads: ((...items: object[]) => void)[] = [];
  const posts: ((job: object) => void)[] = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/auth/session') return Promise.resolve(Response.json(session));
    if (path !== '/api/v1/imports') throw new Error(`unexpected request ${init.method ?? 'GET'} ${path}`);
    const { promise, resolve } = Promise.withResolvers<Response>();
    if (init.method === 'POST') posts.push((job) => resolve(Response.json(job, { status: 202 })));
    else reads.push((...items) => resolve(Response.json({ items })));
    return promise;
  });
  const root = mount(SettingsImports);
  return {
    root,
    reads,
    posts,
    show(visible: boolean) {
      hidden = !visible;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    startButton: () =>
      [...root.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Start import')!,
    async submit() {
      const username = root.querySelector<HTMLInputElement>('#import-username')!;
      username.value = 'alice';
      username.dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
      root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
    },
    async stop() {
      await act(() => render(null, root));
      const timers = vi.getTimerCount();
      vi.useRealTimers();
      delete (document as { hidden?: boolean }).hidden;
      expect(timers).toBe(0);
    },
  };
}

it('polls an active import, stops while hidden, catches up once on return, and stops on a terminal state', async () => {
  const h = importsHarness();
  await settle();
  expect(h.reads).toHaveLength(1);
  h.reads[0]!(importJob('alice', 'fetching'));
  await settle();
  expect(vi.getTimerCount()).toBe(1);

  vi.advanceTimersByTime(7_500);
  await settle();
  expect(h.reads).toHaveLength(2);
  h.reads[1]!(importJob('alice', 'fetching'));
  await settle();

  h.show(false);
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(10_000);
  await settle();
  expect(h.reads).toHaveLength(2);

  h.show(true);
  await settle();
  expect(h.reads).toHaveLength(3);
  h.reads[2]!(importJob('alice', 'done'));
  await settle();
  expect(h.root.textContent).toContain('lastfm api import: done');
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(10_000);
  await settle();
  expect(h.reads).toHaveLength(3);
  await h.stop();
});

it('defers the refresh of an import accepted while hidden to one read on return', async () => {
  const h = importsHarness();
  await settle();
  h.reads[0]!();
  await settle();
  await h.submit();
  h.show(false);
  h.posts[0]!(importJob('alice', 'fetching'));
  await settle();
  expect(h.reads).toHaveLength(1);

  h.show(true);
  await settle();
  expect(h.reads).toHaveLength(2);
  h.reads[1]!(importJob('alice', 'fetching'));
  await settle();
  expect(h.reads).toHaveLength(2);
  expect(h.startButton().disabled).toBe(false);
  await h.stop();
});

it('reads once on return when a list read and an import both finished while hidden', async () => {
  const h = importsHarness();
  await settle();
  await h.submit();
  h.show(false);
  h.posts[0]!(importJob('alice', 'fetching'));
  await settle();
  h.reads[0]!();
  await settle();
  expect(h.reads).toHaveLength(1);

  h.show(true);
  await settle();
  expect(h.reads).toHaveLength(2);
  h.reads[1]!(importJob('alice', 'fetching'));
  await settle();
  expect(h.reads).toHaveLength(2);
  await h.stop();
});

it('keeps Start import disabled until the accepted job is listed', async () => {
  const h = importsHarness();
  await settle();
  await h.submit();
  expect(h.posts).toHaveLength(1);
  h.posts[0]!(importJob('alice', 'fetching'));
  await settle();
  expect(h.startButton().disabled).toBe(true);

  h.reads[0]!();
  await settle();
  expect(h.startButton().disabled).toBe(true);
  expect(h.reads).toHaveLength(2);
  h.reads[1]!(importJob('alice', 'fetching'));
  await settle();
  expect(h.root.textContent).toContain('for alice');
  expect(h.startButton().disabled).toBe(false);
  expect(h.posts).toHaveLength(1);
  await h.stop();
});

const bob: Session = {
  ...session,
  did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb',
  handle: 'bob.test',
  username: 'bob',
  csrfToken: 'bob-csrf',
};

/** The imports page wired to the cookie session as main.tsx does it. */
async function importsWithCookieSession() {
  const server = { cookie: session as Session | 'unavailable', sessionReads: 0 };
  let heldSession: Promise<void> | null = null;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    const { cookie } = server;
    if (path === '/api/v1/auth/session') {
      server.sessionReads += 1;
      await heldSession;
      return cookie === 'unavailable' ? new Response(null, { status: 503 }) : Response.json(cookie);
    }
    if (path === '/api/v1/imports')
      return Response.json({
        items: [importJob(cookie === session ? 'alice-history' : 'bob-history', 'done')],
      });
    throw new Error(`unexpected request GET ${path}`);
  });
  const client = sessionClient();
  const state = createAppState();
  const stopListening = listenForSessionReady(client);
  const unsubscribe = client.subscribe((current, reauthRequired, kind) =>
    setSession(state, current, null, { reauthRequired, kind }),
  );
  await client.refresh();
  const root = document.createElement('div');
  render(
    <AppStateContext.Provider value={state}>
      <SettingsImports />
    </AppStateContext.Provider>,
    root,
  );
  await vi.waitFor(() => expect(root.textContent).toContain('alice-history'));
  const draft = root.querySelector<HTMLInputElement>('#import-username')!;
  draft.value = 'alice-draft';
  draft.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
  return {
    root,
    server,
    state,
    draft: () => root.querySelector<HTMLInputElement>('#import-username')?.value,
    holdSession() {
      const gate = Promise.withResolvers<void>();
      heldSession = gate.promise;
      return gate.resolve;
    },
    async stop() {
      await act(() => render(null, root));
      stopListening();
      unsubscribe();
      client.unauthorized();
    },
  };
}

it.each([
  ['visibility', () => document.dispatchEvent(new Event('visibilitychange'))],
  ['focus', () => window.dispatchEvent(new Event('focus'))],
])('drops the previous account before showing the new one on %s', async (_name, comeBack) => {
  const h = await importsWithCookieSession();
  const release = h.holdSession();
  h.server.cookie = bob;
  comeBack();
  await settle();
  expect(h.root.textContent).not.toContain('bob-history');
  release();
  await vi.waitFor(() => expect(h.root.textContent).toContain('bob-history'));
  expect(h.root.textContent).not.toContain('alice-history');
  expect(h.draft() ?? '').toBe('');
  await h.stop();
});

it('keeps the draft and the session object when the same account is still signed in', async () => {
  const h = await importsWithCookieSession();
  const before = h.state.session.value;
  const reads = h.server.sessionReads;
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('focus'));
  await settle();
  expect(h.server.sessionReads).toBe(reads + 1);
  expect(h.state.session.value).toBe(before);
  expect(h.draft()).toBe('alice-draft');
  await h.stop();
});

it('shows no catch-up data while the signed-in account cannot be confirmed', async () => {
  const h = await importsWithCookieSession();
  h.server.cookie = 'unavailable';
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(h.root.textContent).toContain('Imports could not be updated.'));
  expect(h.root.textContent).not.toContain('bob-history');
  h.server.cookie = bob;
  [...h.root.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Try again')!.click();
  await vi.waitFor(() => expect(h.root.textContent).toContain('bob-history'));
  expect(h.draft() ?? '').toBe('');
  await h.stop();
});

it('reauth_required settings pages show account data without mutation forms', async () => {
  const reauth = { ...session, handle: null, status: 'reauth_required' as const };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/account/credentials') return Response.json(credentials);
    if (path === '/api/v1/imports') return Response.json({ items: [] });
    if (path === '/api/v1/links') return Response.json({ items: [] });
    throw new Error(`unexpected request GET ${path}`);
  });

  for (const Component of [SettingsCredentials, SettingsImports] as const) {
    const root = mount(Component, reauth);
    await vi.waitFor(() => expect(root.textContent).toContain('Sign in again'));
    expect(root.querySelector('form')).toBeNull();
    expect([...root.querySelectorAll('button')].map((button) => button.textContent?.trim())).not.toContain('Revoke');
    await act(() => render(null, root));
  }

  const links = mount(SettingsLinks, reauth);
  await vi.waitFor(() => expect(links.textContent).toContain('Sign in again'));
  expect(links.querySelector('form')).toBeNull();
  expect(links.querySelector('button')).toBeNull();
  render(null, links);

  window.history.replaceState(null, '', '/lastfm/authorize?api_key=app-key');
  const authorize = mount(LastfmAuthorize, reauth);
  await vi.waitFor(() => expect(authorize.textContent).toContain('Sign in again'));
  expect(authorize.querySelector<HTMLButtonElement>('button:last-child')?.disabled).toBe(true);
  render(null, authorize);
});

it('labels unissued Last.fm clients and exposes the callback host without rendering the token', async () => {
  window.history.replaceState(
    null,
    '',
    '/lastfm/authorize?api_key=unissued&token=deadbeef&cb=https%3A%2F%2Fdesktop.example%2Fcallback',
  );
  vi.stubGlobal('fetch', async () => Response.json(credentials));
  const root = mount(LastfmAuthorize);
  await vi.waitFor(() => expect(root.textContent).toContain('Unverified application'));
  expect(root.textContent).toContain('desktop.example');
  expect(root.textContent).not.toContain('deadbeef');
  expect(root.querySelector('button')?.textContent).toBe('Deny');
  await act(() => render(null, root));
});
