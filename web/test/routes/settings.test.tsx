import { render } from 'preact';
import { act } from 'preact/test-utils';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { App } from '../../src/app';
import { OutboxService } from '../../src/components/outbox-service';
import { type ScreenServices, ServicesProvider } from '../../src/components/services';
import Settings, { IndexingSection } from '../../src/routes/settings';
import SettingsCredentials from '../../src/routes/settings-credentials';
import SettingsImports from '../../src/routes/settings-imports';
import SettingsLinks from '../../src/routes/settings-links';
import { AppStateContext, createAppState, setSession } from '../../src/state/store';
import { refreshTimeZonePreference, TIME_ZONE_STORAGE_KEY } from '../../src/state/time-zone';
import { signIn, stubServer } from '../cookie-session';
import { settle } from '../settle';
import { META, manualServices, mount, SESSION } from './support';

async function accountRead(input: RequestInfo | URL) {
  if (String(input) === '/api/v1/account') return Response.json({ shareNowPlaying: false });
  throw new Error(`unexpected request ${String(input)}`);
}

describe('web/test/routes/settings.test.tsx', () => {
  it('shows the browser timezone setting signed out, persists selection, and refreshes its example', async () => {
    localStorage.removeItem(TIME_ZONE_STORAGE_KEY);
    refreshTimeZonePreference();
    const app = mount('/settings');
    await vi.waitFor(() => expect(app.root.querySelector('#time-zone')).not.toBeNull());
    const select = app.root.querySelector<HTMLSelectElement>('#time-zone')!;
    expect(app.root.textContent).toContain('Times across the app are shown in this zone. Saved in this browser only.');
    select.value = 'Asia/Tokyo';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(localStorage.getItem(TIME_ZONE_STORAGE_KEY)).toBe('Asia/Tokyo'));
    const tokyo = new Intl.DateTimeFormat(undefined, { timeZone: 'Asia/Tokyo', timeZoneName: 'short' })
      .formatToParts(Date.now())
      .find((part) => part.type === 'timeZoneName')!.value;
    const example = app.root.querySelector('[role="status"]')?.textContent;
    expect(example).toMatch(/^Example: /);
    expect(example).toContain(tokyo);
    app.cleanup();
  });

  it('treats an invalid stored timezone as automatic', async () => {
    localStorage.setItem(TIME_ZONE_STORAGE_KEY, 'Mars/Olympus_Mons');
    refreshTimeZonePreference();
    const app = mount('/settings');
    await vi.waitFor(() => expect(app.root.querySelector<HTMLSelectElement>('#time-zone')?.value).toBe('auto'));
    app.cleanup();
    localStorage.removeItem(TIME_ZONE_STORAGE_KEY);
    refreshTimeZonePreference();
  });

  it('isolates sharing reads and pending writes across A to B to A account changes', async () => {
    const accountA = SESSION;
    const accountB = { ...SESSION, did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' as typeof SESSION.did, handle: 'bob.test' };
    const reads: Array<(response: Response) => void> = [];
    const patches: Array<(response: Response) => void> = [];
    stubServer(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input), 'https://music.test');
      if (url.pathname === '/api/v1/account' && (init.method ?? 'GET') === 'GET')
        return new Promise<Response>((resolve) => reads.push(resolve));
      if (url.pathname === '/api/v1/account' && init.method === 'PATCH')
        return new Promise<Response>((resolve) => patches.push(resolve));
      return Response.json({ error: { code: 'not_found', message: 'not found', requestId: 'test' } }, { status: 404 });
    });
    await signIn(accountA);
    const app = mount('/settings');
    app.state.session.value = accountA;
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    reads[0]!(Response.json({ shareNowPlaying: true }));
    const checkbox = () => app.root.querySelector<HTMLInputElement>('.share-now-playing input')!;
    await vi.waitFor(() => expect(checkbox().checked).toBe(true));
    checkbox().click();
    await vi.waitFor(() => expect(patches).toHaveLength(1));

    await signIn(accountB);
    app.state.session.value = accountB;
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    expect(checkbox().checked).toBe(false);
    expect(checkbox().disabled).toBe(true);
    patches[0]!(Response.json({ shareNowPlaying: false }));
    await Promise.resolve();
    expect(checkbox().checked).toBe(false);
    expect(checkbox().disabled).toBe(true);
    reads[1]!(Response.json({ shareNowPlaying: false }));
    await vi.waitFor(() => expect(checkbox().disabled).toBe(false));
    checkbox().click();
    await vi.waitFor(() => expect(patches).toHaveLength(2));

    await signIn(accountA);
    app.state.session.value = accountA;
    await vi.waitFor(() => expect(reads).toHaveLength(3));
    expect(checkbox().checked).toBe(false);
    expect(checkbox().disabled).toBe(true);
    patches[1]!(
      Response.json({ error: { code: 'unavailable', message: 'unavailable', requestId: 'test' } }, { status: 503 }),
    );
    await Promise.resolve();
    expect(checkbox().disabled).toBe(true);
    expect(app.root.querySelector('[role="alert"]')).toBeNull();
    reads[2]!(Response.json({ shareNowPlaying: true }));
    await vi.waitFor(() => expect(checkbox().checked).toBe(true));
    expect(app.root.textContent).not.toContain('did:plc:');
    app.cleanup();
  });

  it('shows server session identity and the public export link without a local browser outbox', async () => {
    vi.stubGlobal('fetch', accountRead);
    const app = mount('/settings');
    app.state.session.value = SESSION;
    await vi.waitFor(() => expect(app.root.querySelector('a.export-link')).not.toBeNull());
    expect(app.root.textContent).toContain('Signed in as');
    expect(app.root.querySelector('a.export-link')?.getAttribute('href')).toContain(
      `/api/v1/users/${SESSION.did}/export`,
    );
    app.cleanup();
  });

  it('disconnect confirmation explains the public opt-out and sends the confirmed choice', async () => {
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL('https://music.test/settings');
    const api = new ApiClient({
      fetch: async (input) => {
        const path = new URL(input, 'https://music.test').pathname;
        if (path === '/api/v1/records/status')
          return Response.json({
            uri: `at://${SESSION.did}/com.example.atmusic.settings/self`,
            state: 'indexed',
            cid: 'bafyreieogjytekr7rpqty3rtkfjjglj35ub2ipqjh6ftn7rbxwqe5242jq',
            revision: '3mfixture',
            indexing: { state: 'current', caughtUp: true, lastIndexedAt: null, lagSeconds: 0 },
          });
        throw new Error(`unexpected request ${path}`);
      },
    });
    const state = createAppState({ api });
    const outbox = new OutboxService(SESSION, META.lexiconPrefix!);
    const disconnect = vi.fn(async () => ({ id: 'op-1' }) as never);
    outbox.disconnect = disconnect;
    const services: ScreenServices = {
      clock: { nowMs: () => Date.parse('2026-01-15T12:00:00Z') },
      random: { bytes: (n) => new Uint8Array(n), float: () => 0 },
      ticker: { every: () => () => undefined },
      session: async () => ({
        signIn: async () => undefined,
        signOut: async () => undefined,
        expiry: async () => null,
      }),
      outbox: async () => outbox,
      closeOutbox: async () => undefined,
    };
    const root = document.createElement('div');
    document.body.append(root);
    render(
      <AppStateContext.Provider value={state}>
        <ServicesProvider value={services}>
          <IndexingSection outbox={outbox} />
        </ServicesProvider>
      </AppStateContext.Provider>,
      root,
    );
    await vi.waitFor(() => expect(root.querySelector('[data-indexing="enabled"]')).not.toBeNull());
    [...root.querySelectorAll('button')].find((button) => button.textContent === 'Stop indexing…')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-confirm="stop-indexing"]')).not.toBeNull());
    const copy = root.querySelector('[data-confirm="stop-indexing"]')!.textContent ?? '';
    expect(copy).toContain('remain in your PDS as public records');
    expect(copy).toContain('opt-out record is public too');
    expect(copy).toContain('download it first. This only works while indexing is on');
    expect(copy).not.toMatch(/erase|delete your public records/i);
    [...root.querySelectorAll('button')].find((button) => button.textContent === 'Stop indexing')!.click();
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalledOnce());
    render(null, root);
    root.remove();
  });

  it('sign out calls the server-session port and removes authenticated UI', async () => {
    vi.stubGlobal('fetch', accountRead);
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL('https://music.test/settings');
    const api = new ApiClient({
      fetch: async () =>
        Response.json(
          { error: { code: 'not_found', message: 'not found', requestId: '00000000-0000-4000-8000-000000000001' } },
          { status: 404 },
        ),
    });
    const state = createAppState({ api });
    state.session.value = SESSION;
    state.handle.value = SESSION.handle;
    const signOut = vi.fn(async () => setSession(state, null, null, { kind: 'signed_out' }));
    const services: ScreenServices = {
      clock: { nowMs: () => Date.parse('2026-01-15T12:00:00Z') },
      random: { bytes: (n) => new Uint8Array(n), float: () => 0 },
      ticker: { every: () => () => undefined },
      session: async () => ({ signIn: async () => undefined, signOut, expiry: async () => null }),
      outbox: async () => {
        throw new Error('publishing is unavailable in this test');
      },
      closeOutbox: async () => undefined,
    };
    const root = document.createElement('div');
    document.body.append(root);
    render(
      <AppStateContext.Provider value={state}>
        <ServicesProvider value={services}>
          <App state={state} loadMetaOnMount={false} />
        </ServicesProvider>
      </AppStateContext.Provider>,
      root,
    );
    await vi.waitFor(() => expect(root.textContent).toContain('Signed in as'));
    [...root.querySelectorAll('button')].find((button) => button.textContent === 'Sign out')!.click();
    await vi.waitFor(() => expect(root.textContent).toContain('You have signed out'));
    expect(signOut).toHaveBeenCalledOnce();
    expect(root.textContent).not.toContain(`Signed in as @${SESSION.handle}`);
    render(null, root);
    root.remove();
  });

  it.each([
    [429, 'rate_limited', 'Too many requests. Try again in 29 seconds.'],
    [503, 'service_busy', 'The server is busy. Try again in 29 seconds.'],
  ])('a sign-out refused with %i %s says when to try again, and the queue goes on', async (status, code, text) => {
    onTestFinished(() => sessionStorage.clear());
    const operation = {
      id: 'op-1',
      kind: 'scrobble.create',
      origin: 'web',
      state: 'queued',
      attempts: 0,
      createdAt: '2026-01-15T12:00:00Z',
      updatedAt: '2026-01-15T12:00:00Z',
    };
    const row = {
      id: 'op-1',
      did: SESSION.did,
      kind: 'scrobble_create',
      uri: 'at://x',
      state: 'queued',
      seq: 1,
      dueAt: 1,
    };
    sessionStorage.setItem(`atmusic:server-operations:${SESSION.did}`, JSON.stringify([row]));
    let operationReads = 0;
    stubServer(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === '/api/v1/account') return Response.json({ shareNowPlaying: false });
      if (path === '/api/v1/operations/op-1') {
        operationReads++;
        return Response.json(operation);
      }
      if (path === '/api/v1/auth/logout')
        return Response.json(
          { error: { code, message: 'refused', requestId: 'r1' } },
          { status, headers: { 'retry-after': '29' } },
        );
      throw new Error(`unexpected request ${path}`);
    });
    const { services, tick } = manualServices();
    const state = createAppState({
      api: new ApiClient({ fetch: async () => new Response(null, { status: 404 }) }),
    });
    state.meta.value = { ...META, capabilities: [...META.capabilities, 'publication'] };
    await signIn(SESSION, state);
    const root = document.createElement('div');
    await act(() =>
      render(
        <AppStateContext.Provider value={state}>
          <ServicesProvider value={services}>
            <Settings />
          </ServicesProvider>
        </AppStateContext.Provider>,
        root,
      ),
    );
    await act(settle);
    expect(operationReads).toBe(1);

    [...root.querySelectorAll('button')].find((button) => button.textContent === 'Sign out')!.click();
    await act(settle);
    expect(root.querySelector('[role="alert"]')?.textContent).toBe(`Sign out did not complete. ${text}`);
    expect(root.textContent).toContain('Signed in as');
    tick();
    await act(settle);
    expect(operationReads).toBe(2);
    await act(() => render(null, root));
  });

  it('does not show signed-out UI or erase a different account after a late sign-out', async () => {
    vi.stubGlobal('fetch', accountRead);
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL('https://music.test/settings');
    const api = new ApiClient({ fetch: async () => new Response(null, { status: 404 }) });
    const state = createAppState({ api });
    state.session.value = SESSION;
    const other = { ...SESSION, did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' as typeof SESSION.did, handle: 'bob.test' };
    let finishSignOut!: () => void;
    const signOut = vi.fn(() => new Promise<void>((resolve) => (finishSignOut = resolve)));
    const services: ScreenServices = {
      clock: { nowMs: () => Date.parse('2026-01-15T12:00:00Z') },
      random: { bytes: (n) => new Uint8Array(n), float: () => 0 },
      ticker: { every: () => () => undefined },
      session: async () => ({ signIn: async () => undefined, signOut, expiry: async () => null }),
      outbox: async () => {
        throw new Error('publishing is unavailable in this test');
      },
      closeOutbox: async () => undefined,
    };
    const root = document.createElement('div');
    document.body.append(root);
    render(
      <AppStateContext.Provider value={state}>
        <ServicesProvider value={services}>
          <App state={state} loadMetaOnMount={false} />
        </ServicesProvider>
      </AppStateContext.Provider>,
      root,
    );
    await vi.waitFor(() => expect(root.textContent).toContain('Signed in as'));
    [...root.querySelectorAll('button')].find((button) => button.textContent === 'Sign out')!.click();
    await vi.waitFor(() => expect(signOut).toHaveBeenCalledOnce());
    setSession(state, other);
    finishSignOut();
    await vi.waitFor(() => expect(root.textContent).toContain('Signed in as'));
    expect(root.textContent).not.toContain('did:');
    expect(root.textContent).not.toContain('You have signed out');
    render(null, root);
    root.remove();
  });

  it('the links, imports and credentials screens render server state; a created secret is shown once and gone after navigation', async () => {
    const state = createAppState();
    const root = document.createElement('div');
    document.body.append(root);
    let passwordCreated = false;
    stubServer(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input), 'https://music.test');
      if (url.pathname === '/api/v1/links')
        return Response.json({
          items: [
            {
              id: 'link-1',
              service: 'lastfm',
              remoteUser: 'alice.fm',
              forwardScrobbles: true,
              forwardNowPlaying: false,
              status: 'active',
              lastError: null,
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-01T00:00:00Z',
            },
          ],
        });
      if (url.pathname === '/api/v1/imports')
        return Response.json({
          items: [
            {
              id: 'job-server',
              source: 'lastfm_api',
              remoteUser: 'alice.fm',
              state: 'paused',
              fetched: 4,
              staged: 4,
              duplicates: 0,
              invalid: 0,
              written: 2,
              failed: 0,
              etaSeconds: null,
              error: null,
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-01T00:00:00Z',
            },
          ],
        });
      if (url.pathname === '/api/v1/account/credentials')
        return Response.json({
          appPasswords: passwordCreated
            ? [{ id: 'pw-1', label: 'desktop', createdAt: '2026-01-01T00:00:00Z', lastUsedAt: null }]
            : [],
          listenbrainzTokens: [],
          lastfmApps: [],
          lastfmSessions: [],
        });
      if (url.pathname === '/api/v1/account/app-passwords' && init.method === 'POST') {
        passwordCreated = true;
        return Response.json(
          { id: 'pw-1', label: 'desktop', password: 'ABCD-EFGH', createdAt: '2026-01-01T00:00:00Z' },
          { status: 201 },
        );
      }
      throw new Error(`unexpected request ${init.method ?? 'GET'} ${url.pathname}`);
    });

    await signIn(SESSION, state);
    const show = (Component: typeof SettingsCredentials | typeof SettingsImports | typeof SettingsLinks) =>
      render(
        <AppStateContext.Provider value={state}>
          <Component />
        </AppStateContext.Provider>,
        root,
      );
    show(SettingsLinks);
    await vi.waitFor(() => expect(root.textContent).toContain('alice.fm'));
    expect(root.textContent).toContain('Last.fm');
    show(SettingsImports);
    await vi.waitFor(() => expect(root.textContent).toContain('Import paused.'));
    show(SettingsCredentials);
    await vi.waitFor(() => expect(root.textContent).toContain('No app passwords.'));
    const label = root.querySelector<HTMLInputElement>('#credential-label')!;
    label.value = 'desktop';
    label.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(label.value).toBe('desktop'));
    await vi.waitFor(() =>
      expect(root.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false),
    );
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(root.querySelector<HTMLInputElement>('input[readonly]')?.value).toBe('ABCD-EFGH'));
    expect(root.textContent).toContain('desktop');
    expect(location.href).not.toContain('ABCD-EFGH');
    expect(JSON.stringify(window.history.state)).not.toContain('ABCD-EFGH');
    expect(JSON.stringify(state)).not.toContain('ABCD-EFGH');
    expect(JSON.stringify(Object.fromEntries(Object.entries(sessionStorage)))).not.toContain('ABCD-EFGH');

    window.history.pushState({ page: 'imports' }, '', '/settings/imports');
    render(null, root);
    show(SettingsImports);
    await vi.waitFor(() => expect(root.textContent).toContain('Import paused.'));
    render(null, root);
    show(SettingsCredentials);
    await vi.waitFor(() => expect(root.textContent).toContain('desktop'));
    expect(root.textContent).not.toContain('ABCD-EFGH');
    expect(root.querySelector('input[readonly]')).toBeNull();
    expect(location.href).not.toContain('ABCD-EFGH');
    expect(JSON.stringify(window.history.state)).not.toContain('ABCD-EFGH');
    expect(JSON.stringify([state.session.value, state.handle.value, state.meta.value])).not.toContain('ABCD-EFGH');
    expect(JSON.stringify(Object.fromEntries(Object.entries(sessionStorage)))).not.toContain('ABCD-EFGH');
    render(null, root);
    root.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });
});
