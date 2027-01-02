import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionGate } from '../../src/components/session-gate';
import LastfmAuthorize from '../../src/routes/lastfm-authorize';
import SettingsCredentials from '../../src/routes/settings-credentials';
import SettingsImports from '../../src/routes/settings-imports';
import SettingsLinks from '../../src/routes/settings-links';
import { type Session, sessionClient } from '../../src/session/client';
import { listenForSessionReady } from '../../src/session/reauth-channel';
import { AppStateContext, createAppState, setSession } from '../../src/state/store';
import { answerFor, signIn, stubServer, watchReturns } from '../cookie-session';
import { settle as turns } from '../settle';

const session: Session = {
  did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
  handle: 'alice.test',
  username: 'alice',
  csrfToken: 'csrf',
  status: 'active',
  expiresAt: '2026-12-01T00:00:00Z',
};
const credentials = { appPasswords: [], listenbrainzTokens: [], lastfmApps: [], lastfmSessions: [] };
async function mount(
  Component: typeof SettingsCredentials | typeof SettingsImports | typeof SettingsLinks | typeof LastfmAuthorize,
  currentSession: Session = session,
) {
  const state = createAppState();
  await signIn(currentSession, state);
  watchReturns();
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
  stubServer(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/account/credentials') return Response.json(credentials);
    if (path === '/api/v1/account/app-passwords')
      return Response.json(
        { id: 'pw-1', label: 'desktop', password: 'ABCD-EFGH', createdAt: '2026-01-01T00:00:00Z' },
        { status: 201 },
      );
    throw new Error(`unexpected request ${init.method ?? 'GET'} ${path}`);
  });
  const root = await mount(SettingsCredentials);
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
  stubServer(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'https://music.test');
    const method = (init.method ?? 'GET').toUpperCase();
    requests.push({
      path: url.pathname,
      method,
      csrf: new Headers(init.headers).get('X-CSRF-Token'),
      idempotency: new Headers(init.headers).get('Idempotency-Key'),
    });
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
  const root = await mount(SettingsImports);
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
  stubServer(async (input: RequestInfo | URL, init: RequestInit = {}) => {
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
    if (path === '/api/v1/imports') return Response.json(poll);
    throw new Error(`unexpected request ${init.method ?? 'GET'} ${path}`);
  });
  const root = await mount(SettingsImports);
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
  stubServer(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/imports') {
      reads += 1;
      return Response.json({ items: [] });
    }
    throw new Error(`unexpected request GET ${path}`);
  });
  const root = await mount(SettingsImports);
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
  stubServer(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/imports') {
      reads += 1;
      return reads === 1 ? pending : Response.json({ items: [] });
    }
    throw new Error(`unexpected request GET ${path}`);
  });
  const state = createAppState();
  await signIn(session, state);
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
  await signIn(bob, state);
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
const settle = () => act(turns);

/** The imports page with every list read and import POST held until the test answers it. */
async function importsHarness() {
  let hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const reads: ((...items: object[]) => void)[] = [];
  const posts: ((job: object) => void)[] = [];
  stubServer((input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path !== '/api/v1/imports') throw new Error(`unexpected request ${init.method ?? 'GET'} ${path}`);
    const { promise, resolve } = Promise.withResolvers<Response>();
    if (init.method === 'POST') posts.push((job) => resolve(Response.json(job, { status: 202 })));
    else reads.push((...items) => resolve(Response.json({ items })));
    return promise;
  });
  const root = await mount(SettingsImports);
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
  const h = await importsHarness();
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
  const h = await importsHarness();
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
  const h = await importsHarness();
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

it('keeps a refused upload in its form, says when to try again, and sends it again on request', async () => {
  const uploads: { source: string | null; body: unknown }[] = [];
  let lists = 0;
  stubServer(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'https://music.test');
    if (url.pathname === '/api/v1/imports') {
      lists++;
      return Response.json({ items: [] });
    }
    if (url.pathname !== '/api/v1/imports/upload') throw new Error(`unexpected request ${url.pathname}`);
    uploads.push({ source: url.searchParams.get('source'), body: init.body });
    if (uploads.length > 1) return Response.json(importJob('alice', 'done'), { status: 202 });
    return Response.json(
      { error: { code: 'service_busy', message: 'busy', requestId: 'r1' } },
      { status: 503, headers: { 'retry-after': '5' } },
    );
  });
  const root = await mount(SettingsImports);
  await settle();
  const type = root.querySelector<HTMLSelectElement>('#file-source')!;
  type.value = 'listenbrainz_zip';
  type.dispatchEvent(new Event('change', { bubbles: true }));
  const input = root.querySelector<HTMLInputElement>('#import-file')!;
  const file = new File(['listens'], 'listens.zip');
  const chosen = new DataTransfer();
  chosen.items.add(file);
  input.files = chosen.files;
  const reset = vi.spyOn(input.form!, 'reset');
  await settle();
  input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  const alert = () => root.querySelector('[role="alert"]');
  expect(alert()?.textContent).toContain('The server is busy. Try again in 5 seconds.');
  expect(type.value).toBe('listenbrainz_zip');
  expect(input.files?.[0]).toBe(file);
  expect(reset).not.toHaveBeenCalled();

  expect(lists).toBe(1);
  [...alert()!.querySelectorAll('button')].find((button) => button.textContent === 'Try again')!.click();
  await settle();
  expect(uploads).toEqual([
    { source: 'listenbrainz_zip', body: file },
    { source: 'listenbrainz_zip', body: file },
  ]);
  expect(alert()).toBeNull();
  expect(lists).toBe(2);
  expect(reset).toHaveBeenCalledOnce();
  await act(() => render(null, root));
});

it('keeps Start import disabled until the accepted job is listed', async () => {
  const h = await importsHarness();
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

/** The imports page wired to the cookie session as main.tsx does it, beside a server whose answers can be held. */
async function importsWithCookieSession(jobState = 'done') {
  const server = { cookie: session as Session | null | 'unavailable', requests: [] as string[] };
  const held = new Map<string, Promise<void>>();
  let hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    const { cookie } = server;
    server.requests.push(hidden ? `${path} while hidden` : path);
    await held.get(path);
    if (cookie === null) return new Response(null, { status: 401 });
    if (path === '/api/v1/auth/session')
      return cookie === 'unavailable' ? new Response(null, { status: 503 }) : Response.json(cookie);
    if (path !== '/api/v1/imports') throw new Error(`unexpected request GET ${path}`);
    const owner = cookie === 'unavailable' ? bob : cookie;
    return answerFor(owner.did, Response.json({ items: [importJob(`${owner.username}-history`, jobState)] }));
  });
  const client = sessionClient();
  client.unauthorized();
  const state = createAppState();
  const stopListening = listenForSessionReady(client);
  const unsubscribe = client.subscribe((current, reauthRequired, kind) =>
    setSession(state, current, null, { reauthRequired, kind }),
  );
  await client.refresh();
  const root = document.createElement('div');
  const draft = () => root.querySelector<HTMLInputElement>('#import-username')?.value;
  let mixed = false;
  const observer = new MutationObserver(() => {
    mixed ||= draft() === 'alice-draft' && root.textContent!.includes('bob-history');
  });
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  render(
    <AppStateContext.Provider value={state}>
      <SessionGate>
        <SettingsImports />
      </SessionGate>
    </AppStateContext.Provider>,
    root,
  );
  await vi.waitFor(() => expect(root.textContent).toContain('alice-history'));
  const input = root.querySelector<HTMLInputElement>('#import-username')!;
  input.value = 'alice-draft';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
  server.requests.length = 0;
  return {
    root,
    server,
    state,
    draft,
    show(visible: boolean) {
      hidden = !visible;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    /** Holds the answers to later requests for `path`; each keeps the cookie it was sent with. */
    hold(path: string) {
      const gate = Promise.withResolvers<void>();
      held.set(path, gate.promise);
      return () => {
        held.delete(path);
        gate.resolve();
      };
    },
    async becomesBob() {
      await vi.waitFor(() => expect(root.textContent).toContain('bob-history'));
      await settle();
      expect(root.textContent).not.toContain('alice-history');
      expect(draft() ?? '').toBe('');
      expect(mixed).toBe(false);
    },
    async stop() {
      observer.disconnect();
      await act(() => render(null, root));
      stopListening();
      unsubscribe();
      client.unauthorized();
      delete (document as { hidden?: boolean }).hidden;
    },
  };
}
const SESSION_PATH = '/api/v1/auth/session';
const IMPORTS_PATH = '/api/v1/imports';

it.each([
  ['visibility', () => document.dispatchEvent(new Event('visibilitychange'))],
  ['focus', () => window.dispatchEvent(new Event('focus'))],
])('drops the previous account before showing the new one on %s', async (_name, comeBack) => {
  const h = await importsWithCookieSession();
  const release = h.hold(SESSION_PATH);
  h.server.cookie = bob;
  comeBack();
  await settle();
  expect(h.root.textContent).not.toContain('bob-history');
  release();
  await h.becomesBob();
  await h.stop();
});

it('follows the cookie on return while a check from before the tab was hidden is still out', async () => {
  const h = await importsWithCookieSession();
  const releaseAliceCheck = h.hold(SESSION_PATH);
  window.dispatchEvent(new Event('focus'));
  h.show(false);
  h.server.cookie = bob;
  h.show(true);
  releaseAliceCheck();
  await h.becomesBob();
  await h.stop();
});

it('never shows another account’s answer to a poll, though no other window announced a change', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const h = await importsWithCookieSession('fetching');
  h.server.cookie = bob;
  vi.advanceTimersByTime(2_500);
  await h.becomesBob();
  await h.stop();
  vi.useRealTimers();
});

it('catches up on focus alone, once the same account is confirmed', async () => {
  const h = await importsWithCookieSession();
  const release = h.hold(SESSION_PATH);
  window.dispatchEvent(new Event('focus'));
  await settle();
  expect(h.server.requests).toEqual([SESSION_PATH]);
  release();
  await settle();
  expect(h.server.requests).toEqual([SESSION_PATH, IMPORTS_PATH]);
  await h.stop();
});

it('starts no import read while hidden, even when a session check from before is answered then', async () => {
  const h = await importsWithCookieSession();
  const release = h.hold(SESSION_PATH);
  h.show(true);
  h.show(false);
  release();
  await settle();
  expect(h.server.requests.filter((request) => request.endsWith('while hidden'))).toEqual([]);
  await h.stop();
});

it('sends no import read once a catch-up check has confirmed the sign-out', async () => {
  const h = await importsWithCookieSession();
  h.server.cookie = null;
  const release = h.hold(SESSION_PATH);
  let sent = -1;
  const unsubscribe = h.state.session.subscribe((current) => {
    if (current === null) sent = h.server.requests.length;
  });
  h.show(true);
  release();
  await vi.waitFor(() => expect(sent).toBeGreaterThan(0));
  await settle();
  expect(h.server.requests.slice(sent).filter((path) => path === IMPORTS_PATH)).toEqual([]);
  expect(h.root.textContent).not.toContain('alice-history');
  unsubscribe();
  await h.stop();
});

it('keeps the draft and the session object when the same account is still signed in', async () => {
  const h = await importsWithCookieSession();
  const before = h.state.session.value;
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('focus'));
  await settle();
  expect(h.server.requests).toEqual([SESSION_PATH, IMPORTS_PATH]);
  expect(h.state.session.value).toBe(before);
  expect(h.draft()).toBe('alice-draft');
  await h.stop();
});

it('shows no account’s data while the signed-in account cannot be confirmed', async () => {
  const h = await importsWithCookieSession();
  h.server.cookie = 'unavailable';
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(h.root.textContent).toContain('Your sign-in could not be checked.'));
  expect(h.root.querySelector('#import-username')!.closest('[inert]')).not.toBeNull();
  expect(h.server.requests).toEqual([SESSION_PATH]);
  h.server.cookie = bob;
  [...h.root.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Try again')!.click();
  await h.becomesBob();
  await h.stop();
});

it('reauth_required settings pages show account data without mutation forms', async () => {
  const reauth = { ...session, handle: null, status: 'reauth_required' as const };
  stubServer(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/account/credentials') return Response.json(credentials);
    if (path === '/api/v1/imports') return Response.json({ items: [] });
    if (path === '/api/v1/links') return Response.json({ items: [] });
    throw new Error(`unexpected request GET ${path}`);
  });

  for (const Component of [SettingsCredentials, SettingsImports] as const) {
    const root = await mount(Component, reauth);
    await vi.waitFor(() => expect(root.textContent).toContain('Sign in again'));
    expect(root.querySelector('form')).toBeNull();
    expect([...root.querySelectorAll('button')].map((button) => button.textContent?.trim())).not.toContain('Revoke');
    await act(() => render(null, root));
  }

  const links = await mount(SettingsLinks, reauth);
  await vi.waitFor(() => expect(links.textContent).toContain('Sign in again'));
  expect(links.querySelector('form')).toBeNull();
  expect(links.querySelector('button')).toBeNull();
  render(null, links);

  window.history.replaceState(null, '', '/lastfm/authorize?api_key=app-key');
  const authorize = await mount(LastfmAuthorize, reauth);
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
  stubServer(async () => Response.json(credentials));
  const root = await mount(LastfmAuthorize);
  await vi.waitFor(() => expect(root.textContent).toContain('Unverified application'));
  expect(root.textContent).toContain('desktop.example');
  expect(root.textContent).not.toContain('deadbeef');
  expect(root.querySelector('button')?.textContent).toBe('Deny');
  await act(() => render(null, root));
});
