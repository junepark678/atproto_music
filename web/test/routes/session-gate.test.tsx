// Private screens, and the private parts of public ones, in the real app, wired to the cookie session as main.tsx does
// it, beside a server whose cookie another tab can change at any time.

import { render } from 'preact';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { App } from '../../src/app';
import { createDefaultServices, type ScreenServices, ServicesProvider } from '../../src/components/services';
import { type Session, sessionClient } from '../../src/session/client';
import { announceSessionReady, announceSignedOut } from '../../src/session/reauth-channel';
import { createAppState, setSession } from '../../src/state/store';
import { answerFor, watchReturns } from '../cookie-session';
import { DID, example, META, SESSION } from './support';

const bob: Session = {
  ...SESSION,
  did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb',
  handle: 'bob.test',
  username: 'bob',
  csrfToken: 'bob-csrf',
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/** Long enough for a render, too short for an effect to correct it. */
const nextRender = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const importJob = (user: string) => ({
  id: `job-${user}`,
  source: 'lastfm_api',
  remoteUser: `${user}-history`,
  state: 'done',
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

const op = (id: string, seq: number, rest: object) => ({
  id,
  did: DID,
  state: 'queued',
  seq,
  dueAt: 1,
  attempts: 1,
  createdAt: 1,
  updatedAt: 1,
  ...rest,
});
const OWN_ROW = `at://${DID}/com.example.atmusic.scrobble/r01`;
/** Alice has an unshared track on, and a follow, a scrobble and a changed record that are still on their way. */
function seedAlice() {
  sessionStorage.setItem(
    `atmusic:server-operations:${DID}`,
    JSON.stringify([
      op('op-1', 1, { kind: 'follow_create', uri: 'at://follow', subject: bob.did }),
      op('op-2', 2, {
        kind: 'scrobble_create',
        uri: `at://${DID}/com.example.atmusic.scrobble/new`,
        record: { artist: 'Nobody', track: 'Pending Track', listenedAt: '2026-01-15T11:00:00Z' },
      }),
      op('op-3', 3, { kind: 'scrobble_create', uri: OWN_ROW, state: 'published' }),
    ]),
  );
}
const playing = (track: string, shared?: boolean) => ({
  artist: 'Nobody',
  track,
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  updatedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
  source: 'listenbrainz',
  ...(shared === undefined ? {} : { shared }),
});

/** The reads anyone may make; only alice sees her unshared track. */
function publicRead(
  pathname: string,
  viewer: Session | null,
  server: { shared: boolean; unindexed: boolean; empty: boolean },
) {
  const user = decodeURIComponent(/^\/api\/v1\/users\/([^/]+)\//.exec(pathname)?.[1] ?? '');
  const serverTime = new Date().toISOString();
  if (pathname === '/api/v1/feed' || pathname.endsWith('/scrobbles'))
    return { ...example<object>('scrobble-page'), ...(server.empty ? { items: [] } : {}) };
  if (pathname === '/api/v1/feed/now-playing')
    return {
      items: viewer?.did === DID ? [{ did: bob.did, handle: 'bob.test', nowPlaying: playing('Friend Track') }] : [],
      serverTime,
    };
  if (pathname.endsWith('/now-playing')) {
    const own = viewer?.did === user;
    const on = user === DID && (own || server.shared);
    return { nowPlaying: on ? playing('Alice Track', own ? server.shared : undefined) : null, serverTime };
  }
  if (pathname.endsWith('/profile') && !server.unindexed)
    return { ...example<object>('profile'), did: user, handle: user === DID ? 'alice.test' : 'bob.test' };
  if (pathname.endsWith('/stats')) return example<object>('stats');
  if (pathname.endsWith('/following')) return { ...example<object>('follow-page'), items: [] };
  return null;
}

async function open(path: string, { unindexed = false, empty = false, cookie = SESSION as Session | null } = {}) {
  const server = {
    cookie,
    /** Answers every session check with this status instead. */
    failing: null as number | null,
    logoutStatus: 204,
    /** Whether alice's track is public. */
    shared: false,
    /** The index knows nobody. */
    unindexed,
    /** Nobody has listened to anything. */
    empty,
    /** Answers the start of a sign-in. */
    start: () => Promise.reject(new TypeError('offline')) as Promise<Response>,
    sent: [] as string[],
  };
  let held: PromiseWithResolvers<void> | null = null;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input), 'https://music.test');
    const method = init.method ?? 'GET';
    const { cookie, failing } = server;
    const token = new Headers(init.headers).get('X-CSRF-Token');
    server.sent.push(method === 'GET' ? pathname : `${method} ${pathname} ${token}`);
    if (pathname === '/api/v1/meta')
      return Response.json({ ...META, capabilities: [...META.capabilities, 'publication'] });
    if (pathname === '/api/v1/auth/session') {
      await held?.promise;
      if (failing !== null) return new Response(null, { status: failing });
      return cookie === null ? new Response(null, { status: 401 }) : Response.json(cookie);
    }
    if (pathname === '/api/v1/auth/start') return server.start();
    const found = publicRead(pathname, cookie, server);
    if (found !== null) return cookie === null ? Response.json(found) : answerFor(cookie.did, Response.json(found));
    if (cookie === null) return new Response(null, { status: 401 });
    const answer = (body: unknown, status = 200) => answerFor(cookie.did, Response.json(body, { status }));
    if (method !== 'GET' && token !== cookie.csrfToken) return answer({}, 403);
    if (pathname === '/api/v1/auth/logout') {
      if (server.logoutStatus === 204) server.cookie = null;
      return answerFor(cookie.did, new Response(null, { status: server.logoutStatus }));
    }
    const created = { id: 'pw-1', createdAt: '2026-01-01T00:00:00Z' };
    if (pathname === '/api/v1/account/app-passwords')
      return answer({ ...created, label: 'made', password: `${cookie.username}-secret` }, 201);
    if (pathname === '/api/v1/account/credentials')
      return answer({
        appPasswords: [{ ...created, label: `${cookie.username}-phone`, lastUsedAt: null }],
        listenbrainzTokens: [],
        lastfmApps: [],
        lastfmSessions: [],
      });
    if (pathname === '/api/v1/imports') return answer({ items: [importJob(cookie.username)] });
    if (pathname === '/api/v1/links') return answer({ items: [] });
    if (pathname === '/api/v1/account') return answer({ shareNowPlaying: true });
    return answer(
      { error: { code: 'not_found', message: 'not found', requestId: '00000000-0000-4000-8000-000000000001' } },
      404,
    );
  });
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(`https://music.test${path}`);
  const client = sessionClient();
  client.unauthorized();
  const state = createAppState();
  const unsubscribe = client.subscribe((session, reauthRequired, kind) =>
    setSession(state, session, null, { reauthRequired, kind }),
  );
  watchReturns();
  await client.refresh();
  const ticks = new Set<() => void>();
  const services: ScreenServices = {
    ...createDefaultServices(),
    ticker: {
      every: (_ms, tick) => {
        ticks.add(tick);
        return () => ticks.delete(tick);
      },
    },
  };
  const root = document.createElement('div');
  document.body.append(root);
  render(
    <ServicesProvider value={services}>
      <App state={state} />
    </ServicesProvider>,
    root,
  );
  onTestFinished(() => {
    render(null, root);
    root.remove();
    unsubscribe();
    client.unauthorized();
    sessionStorage.clear();
  });
  const button = (text: string) =>
    [...root.querySelectorAll('button')].find((element) => element.textContent?.trim() === text);
  return {
    root,
    server,
    state,
    button,
    tick: () => {
      for (const tick of [...ticks]) tick();
    },
    /** Everything a user or assistive technology can reach. */
    visible() {
      const copy = root.cloneNode(true) as HTMLElement;
      for (const hidden of copy.querySelectorAll('[inert]')) hidden.remove();
      return copy.textContent ?? '';
    },
    reachable: (selector: string) => {
      const element = root.querySelector(selector);
      return element !== null && element.closest('[inert]') === null;
    },
    async type(selector: string, value: string) {
      const input = await vi.waitFor(() => {
        const found = root.querySelector<HTMLInputElement>(selector);
        expect(found).not.toBeNull();
        return found!;
      });
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
      return input;
    },
    submit: (selector: string) =>
      root
        .querySelector(selector)!
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    /** Holds every later session check until the returned function is called. */
    hold() {
      const gate = Promise.withResolvers<void>();
      held = gate;
      return async () => {
        held = null;
        gate.resolve();
        await settle();
      };
    },
  };
}
type Harness = Awaited<ReturnType<typeof open>>;

const show = () => void document.dispatchEvent(new Event('visibilitychange'));
const focus = () => {
  window.dispatchEvent(new Event('blur'));
  window.dispatchEvent(new Event('focus'));
};

/** Alice's credentials page with a one-time password on it and a label half typed. */
async function openCredentials() {
  const h = await open('/settings/credentials');
  await h.type('#credential-label', 'made');
  h.submit('#credential-label');
  await vi.waitFor(() => expect(h.root.querySelector<HTMLInputElement>('input[readonly]')?.value).toBe('alice-secret'));
  await h.type('#credential-label', 'alice-draft');
  expect(h.visible()).toContain('alice-phone');
  h.server.sent.length = 0;
  return h;
}
const expectLocked = (h: Harness) => {
  for (const selector of ['input[readonly]', '#credential-label', 'form button'])
    expect(h.reachable(selector), selector).toBe(false);
  expect(h.visible()).not.toContain('alice-phone');
};
const expectBobOnly = async (h: Harness) => {
  expect(h.root.innerHTML).not.toContain('alice-phone');
  expect(h.root.querySelector('input[readonly]')).toBeNull();
  expect(h.root.querySelector<HTMLInputElement>('#credential-label')?.value ?? '').toBe('');
  await vi.waitFor(() => expect(h.visible()).toContain('bob-phone'));
};

it.each([
  ['a return to the tab', show],
  ['an announced change', announceSessionReady],
])(
  'hides a one-time password, its form and a draft at once on %s, until the account is known',
  async (_name, event) => {
    const h = await openCredentials();
    h.server.cookie = bob;
    const release = h.hold();
    event();
    await vi.waitFor(() => expectLocked(h));
    expect(h.root.querySelector('.session-gate-notice')!.textContent).toBe('');
    await vi.waitFor(() => expect(h.visible()).toContain('Checking your sign-in…'));
    expectLocked(h);
    expect(h.visible()).not.toContain('did:');
    await release();
    await expectBobOnly(h);
  },
);

it('locks within the render that follows the return', async () => {
  const h = await openCredentials();
  h.hold();
  show();
  await nextRender();
  expectLocked(h);
});

it.each([
  ['a return to the tab', show],
  ['focus alone', focus],
])('stays locked when the check after %s fails, and offers a retry', async (_name, event) => {
  const h = await openCredentials();
  h.server.cookie = bob;
  h.server.failing = 503;
  event();
  await vi.waitFor(() => expect(h.visible()).toContain('Your sign-in could not be checked.'));
  expectLocked(h);
  h.button('Try again')!.click();
  await settle();
  expectLocked(h);
  h.server.failing = null;
  h.button('Try again')!.click();
  await settle();
  await expectBobOnly(h);
});

it('locks on an answer for another account until a check succeeds', async () => {
  const h = await open('/settings/credentials');
  await h.type('#credential-label', 'alice-draft');
  h.server.cookie = bob;
  const release = h.hold();
  sessionClient()
    .request('/api/v1/links', {}, DID)
    .catch(() => undefined);
  await vi.waitFor(() => expect(h.reachable('#credential-label')).toBe(false));
  await release();
  await expectBobOnly(h);
});

it.each([
  ['sends it once the same session is confirmed', SESSION],
  ['drops it when another account is found', bob],
])('leaves the page usable while a focus check runs, holds a submitted form, and %s', async (_name, next) => {
  const h = await openCredentials();
  h.server.cookie = next;
  const release = h.hold();
  focus();
  await settle();
  expect(h.reachable('#credential-label')).toBe(true);
  h.submit('#credential-label');
  await settle();
  expect(h.server.sent).toEqual(['/api/v1/auth/session']);
  await release();
  const posts = h.server.sent.filter((request) => request.startsWith('POST'));
  expect(posts).toEqual(next === bob ? [] : [`POST /api/v1/account/app-passwords ${SESSION.csrfToken}`]);
  if (next === bob) await expectBobOnly(h);
});

it('gives back the same draft and focus once the same session is confirmed', async () => {
  const h = await openCredentials();
  const input = h.root.querySelector<HTMLInputElement>('#credential-label')!;
  input.focus();
  const release = h.hold();
  show();
  await nextRender();
  expectLocked(h);
  // happy-dom leaves the focus on an element that a browser would take it from.
  input.blur();
  await release();
  expect(h.root.querySelector('#credential-label')).toBe(input);
  expect(h.reachable('#credential-label')).toBe(true);
  expect(input.value).toBe('alice-draft');
  expect(document.activeElement).toBe(input);
  expect(h.root.querySelector<HTMLInputElement>('input[readonly]')?.value).toBe('alice-secret');
});

it.each([
  ['/settings', '.share-now-playing input'],
  ['/settings/links', '#listenbrainz-token'],
  ['/settings/imports', '#import-username'],
  ['/scrobble', '[name="artist"]'],
  ['/lastfm/authorize?api_key=app-key', 'dl'],
])('covers %s', async (path, selector) => {
  const h = await open(path);
  await vi.waitFor(() => expect(h.reachable(selector)).toBe(true));
  h.hold();
  show();
  await vi.waitFor(() => expect(h.reachable(selector)).toBe(false));
});

/** Per public page: what everyone may see, and what only alice may. */
const PUBLIC_PAGES: Array<[path: string, everyone: string[], private_: string[]]> = [
  [
    '/feed',
    ['Feed', 'Jóga'],
    ['Alice Track', 'Only you can see this', 'Friend Track', 'waiting for the index', 'Delete'],
  ],
  [
    `/u/${DID}`,
    ['@alice.test', 'Statistics', 'Jóga'],
    [
      'Alice Track',
      'Only you can see this',
      'Not in the index yet',
      'Pending Track',
      'waiting for the index',
      'Delete',
    ],
  ],
  [`/u/${bob.did}`, ['@bob.test', 'Statistics', 'Jóga'], ['Follow queued']],
];
const HEADER = ['My profile', 'Add scrobble', 'Settings', 'Signed in as'];

describe.each(PUBLIC_PAGES)('on %s', (path, everyone, mine) => {
  const expectPublicOnly = (h: Harness) => {
    for (const text of everyone) expect(h.visible()).toContain(text);
    for (const text of [...mine, ...HEADER]) expect(h.visible()).not.toContain(text);
  };
  const expectAll = (h: Harness) => {
    for (const text of [...everyone, ...mine, ...HEADER]) expect(h.visible()).toContain(text);
  };
  async function openSeeded() {
    seedAlice();
    const h = await open(path);
    await vi.waitFor(() => expectAll(h));
    return h;
  }

  it('hides only the private parts within the render that follows a return, and brings them back', async () => {
    const h = await openSeeded();
    const button = h.button('Delete');
    button?.click();
    await settle();
    const confirm = h.button('Confirm delete');
    confirm?.focus();
    const release = h.hold();
    show();
    await nextRender();
    expectPublicOnly(h);
    await settle();
    expectPublicOnly(h);
    confirm?.blur();
    await release();
    expect(h.button('Confirm delete')).toBe(confirm);
    if (confirm) expect(document.activeElement).toBe(confirm);
    expectAll(h);
  });

  it.each([
    ['a return to the tab', show],
    ['focus alone', focus],
  ])('offers a retry beside the public content when the check after %s fails', async (_name, event) => {
    const h = await openSeeded();
    h.server.failing = 503;
    event();
    await vi.waitFor(() => expect(h.visible()).toContain('Your sign-in could not be checked.'));
    expectPublicOnly(h);
    h.server.failing = null;
    h.button('Try again')!.click();
    await vi.waitFor(() => expectAll(h));
    expect(h.visible()).not.toContain('Your sign-in could not be checked.');
  });

  it('shows nothing of the earlier account once another is confirmed', async () => {
    const h = await openSeeded();
    h.server.cookie = bob;
    const release = h.hold();
    show();
    await nextRender();
    const shown = new Set<string>();
    const observer = new MutationObserver(() => {
      for (const text of mine) if (h.visible().includes(text)) shown.add(text);
    });
    observer.observe(h.root, { attributes: true, childList: true, characterData: true, subtree: true });
    await release();
    observer.disconnect();
    expect(sessionClient().lock.value).toBe('open');
    expect([...shown]).toEqual([]);
    expect(h.visible()).toContain('Signed in as');
    for (const text of everyone) expect(h.visible()).toContain(text);
  });
});

it('hides nothing on a public page while a focus check runs', async () => {
  seedAlice();
  const h = await open('/feed');
  await vi.waitFor(() => expect(h.visible()).toContain('Delete'));
  const before = h.visible();
  h.hold();
  focus();
  await settle();
  expect(h.visible()).toBe(before);
});

it('keeps a shared track on its owner’s profile in sight, where everyone can see it', async () => {
  const h = await open(`/u/${DID}`);
  await vi.waitFor(() => expect(h.visible()).toContain('Only you can see this'));
  h.server.shared = true;
  show();
  await vi.waitFor(() => expect(h.visible()).not.toContain('Only you can see this'));
  h.hold();
  show();
  await nextRender();
  expect(sessionClient().lock.value).toBe('checking');
  expect(h.visible()).toContain('Alice Track');
});

it('hides the accounts someone follows, but not the tab that lists them', async () => {
  const h = await open('/feed?scope=following');
  await vi.waitFor(() => expect(h.visible()).toContain('Jóga'));
  h.hold();
  show();
  await nextRender();
  expect(h.visible()).not.toContain('Jóga');
  expect(h.reachable('#feed-tab-following')).toBe(true);
  h.root.querySelector<HTMLButtonElement>('#feed-tab-global')!.click();
  await vi.waitFor(() => expect(h.visible()).toContain('Jóga'));
  expect(sessionClient().lock.value).toBe('checking');
});

it.each([
  ['the sign-in page', '/signin', 'You are signed in as'],
  ['a profile the index does not know', `/u/${DID}`, 'Your account is not in the index yet.'],
  ['a page that does not exist', '/nowhere', 'My profile'],
])('hides whose browser this is on %s, and offers the retry', async (_name, path, text) => {
  const h = await open(path, { unindexed: true });
  await vi.waitFor(() => expect(h.visible()).toContain(text));
  h.server.failing = 503;
  show();
  await vi.waitFor(() => expect(h.button('Try again')).toBeDefined());
  expect(h.visible()).not.toContain(text);
  expect(h.reachable('#page-title')).toBe(true);
});

it('never renders a typed ListenBrainz token for a later sign-in to the same account', async () => {
  const h = await open('/settings/links');
  await h.type('#listenbrainz-token', 'alice-token');
  setSession(h.state, null, null, { kind: 'signed_out' });
  setSession(h.state, { ...SESSION, csrfToken: 'second-session' });
  await nextRender();
  expect(h.root.querySelector<HTMLInputElement>('#listenbrainz-token')!.value).toBe('');
});

it('tells the other tabs of a sign-out while its own session check is still out', async () => {
  const h = await open('/settings');
  await vi.waitFor(() => expect(h.button('Sign out')).toBeDefined());
  const heard: unknown[] = [];
  const channel = new BroadcastChannel('atmusic-session');
  channel.addEventListener('message', ({ data }) => heard.push(data));
  const release = h.hold();
  h.button('Sign out')!.click();
  await vi.waitFor(() => expect(heard).toEqual([{ signedOut: SESSION.csrfToken }]));
  channel.close();
  await release();
  expect(h.visible()).toContain('You have signed out');
});

it('drops “You have signed out” for good once another account signs in', async () => {
  const h = await open('/settings');
  await vi.waitFor(() => expect(h.button('Sign out')).toBeDefined());
  h.button('Sign out')!.click();
  await vi.waitFor(() => expect(h.visible()).toContain('You have signed out'));
  h.server.cookie = bob;
  announceSessionReady();
  await vi.waitFor(() => expect(h.button('Sign out')).toBeDefined());
  expect(h.visible()).not.toContain('You have signed out');
  await settle();
  h.server.cookie = null;
  announceSignedOut(bob);
  await vi.waitFor(() => expect(h.visible()).toContain('Sign in to manage your settings.'));
  expect(h.visible()).not.toContain('You have signed out');
});

it('keeps the outbox polling after a sign-out the server refused', async () => {
  sessionStorage.setItem(
    `atmusic:server-operations:${DID}`,
    JSON.stringify([
      { id: 'op-1', did: DID, kind: 'scrobble_create', uri: 'at://x', state: 'queued', seq: 1, dueAt: 1, attempts: 1 },
    ]),
  );
  const h = await open('/settings');
  const polls = () => h.server.sent.filter((path) => path === '/api/v1/operations/op-1').length;
  await vi.waitFor(() => expect(polls()).toBe(1));
  h.server.logoutStatus = 503;
  h.button('Sign out')!.click();
  await vi.waitFor(() => expect(h.visible()).toContain('Sign out did not complete.'));
  h.tick();
  await vi.waitFor(() => expect(polls()).toBe(2));
});

it.each([
  ['the feed', '/feed'],
  ['one’s own profile', `/u/${DID}`],
])(
  'shows a listen with a queued delete on %s while locked, as everyone sees it, and hides it again',
  async (_n, path) => {
    sessionStorage.setItem(
      `atmusic:server-operations:${DID}`,
      JSON.stringify([op('op-1', 1, { kind: 'scrobble_delete', uri: OWN_ROW })]),
    );
    const h = await open(path);
    await vi.waitFor(() => expect(h.visible()).toContain('No scrobbles yet.'));
    const release = h.hold();
    show();
    await nextRender();
    expect(h.reachable('.scrobble-row')).toBe(true);
    expect(h.visible()).not.toContain('No scrobbles yet.');
    for (const text of ['Delete', 'queued']) expect(h.visible()).not.toContain(text);
    await release();
    expect(h.visible()).toContain('No scrobbles yet.');
    expect(h.root.querySelector('.scrobble-row')).toBeNull();
  },
);

it('hides the “Add scrobble” link of an empty feed, but not that it is empty', async () => {
  const h = await open('/feed', { empty: true });
  await vi.waitFor(() => expect(h.reachable('main a[href="/scrobble"]')).toBe(true));
  const release = h.hold();
  show();
  await nextRender();
  expect(h.reachable('main a[href="/scrobble"]')).toBe(false);
  expect(h.visible()).toContain('No scrobbles yet.');
  await release();
  expect(h.reachable('main a[href="/scrobble"]')).toBe(true);
});

describe('the sign-in form', () => {
  const ended: Session = { ...SESSION, status: 'reauth_required' };
  const bobEnded: Session = { ...bob, status: 'reauth_required' };
  const field = (h: Harness) => h.root.querySelector<HTMLInputElement>('#signin-handle')!;
  const submit = (h: Harness) => h.root.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
  const retries = (h: Harness) =>
    [...h.root.querySelectorAll('button')].filter(
      (button) => button.textContent === 'Try again' && button.closest('[inert]') === null,
    );
  function stubPopup() {
    const popup = { location: { replace: vi.fn() }, sessionStorage: { setItem: vi.fn() }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    return popup;
  }

  it('is hidden while locked, beside one retry and the public text, and goes with its session', async () => {
    const h = await open('/signin?error=denied', { cookie: ended });
    await h.type('#signin-handle', 'alice.test');
    expect(h.visible()).toContain('Your previous session has ended.');
    h.server.failing = 503;
    show();
    await vi.waitFor(() => expect(h.visible()).toContain('Your sign-in could not be checked.'));
    expect(h.reachable('#signin-handle')).toBe(false);
    expect(h.visible()).not.toContain('Your previous session has ended.');
    expect(h.visible()).toContain('Authorization was cancelled.');
    expect(retries(h)).toHaveLength(1);

    h.server.failing = null;
    retries(h)[0]!.click();
    await settle();
    expect(h.reachable('#signin-handle')).toBe(true);
    expect(field(h).value).toBe('alice.test');
    expect(h.visible()).toContain('Your previous session has ended.');
    expect(retries(h)).toHaveLength(1);

    h.server.cookie = bobEnded;
    show();
    await settle();
    expect(h.state.session.value?.did).toBe(bob.did);
    expect(h.reachable('#signin-handle')).toBe(true);
    expect(field(h).value).toBe('');
    expect(h.visible()).toContain('Authorization was cancelled.');
  });

  it('hides why a sign-in could not be started, and drops it with its session', async () => {
    stubPopup();
    const h = await open('/signin', { cookie: ended });
    await h.type('#signin-handle', 'alice.test');
    h.submit('#signin-handle');
    await vi.waitFor(() => expect(h.visible()).toContain('Sign-in could not be started'));
    h.server.cookie = bobEnded;
    const release = h.hold();
    show();
    await nextRender();
    expect(h.visible()).not.toContain('Sign-in could not be started');
    await release();
    expect(h.visible()).not.toContain('Sign-in could not be started');
    expect(submit(h).textContent).toBe('Sign in');
  });

  it('is usable after a replacement and a sign-out, and a late answer of the old attempt changes nothing', async () => {
    for (const late of ['answered', 'refused'] as const) {
      const popup = stubPopup();
      const h = await open('/signin', { cookie: ended });
      const starts: PromiseWithResolvers<Response>[] = [];
      h.server.start = () => {
        starts.push(Promise.withResolvers<Response>());
        return starts.at(-1)!.promise;
      };
      await h.type('#signin-handle', 'alice.test');
      h.submit('#signin-handle');
      await vi.waitFor(() => expect(submit(h).disabled).toBe(true));
      h.server.cookie = bobEnded;
      show();
      await settle();
      h.server.cookie = null;
      announceSignedOut(bobEnded);
      await vi.waitFor(() => expect(h.state.session.value).toBeNull());
      await settle();
      expect(submit(h).disabled, late).toBe(false);
      expect(field(h).value, late).toBe('');

      // A new attempt is under way when the old one is answered.
      await h.type('#signin-handle', 'carol.test');
      h.submit('#signin-handle');
      await vi.waitFor(() => expect(starts).toHaveLength(2));
      starts[0]!.resolve(
        late === 'answered'
          ? Response.json({ authorizeUrl: 'https://issuer.test/alice' })
          : Response.json({ error: { code: 'validation_failed' } }, { status: 422 }),
      );
      await settle();
      expect(popup.location.replace, late).not.toHaveBeenCalled();
      expect(popup.close, late).toHaveBeenCalledOnce();
      expect(submit(h).disabled, late).toBe(true);
      expect(h.visible(), late).not.toContain('could not be');
      expect(field(h).value, late).toBe('carol.test');
      starts[1]!.reject(new TypeError('offline'));
      await settle();
      render(null, h.root);
    }
  });

  it('keeps a visitor’s half-typed handle while nobody is signed in, until a session is there', async () => {
    const h = await open('/signin', { cookie: null });
    const input = await h.type('#signin-handle', 'half.ty');
    const release = h.hold();
    show();
    await nextRender();
    expect(h.reachable('#signin-handle')).toBe(true);
    await release();
    expect(field(h)).toBe(input);
    expect(input.value).toBe('half.ty');
    h.server.failing = 503;
    show();
    await settle();
    expect(field(h)).toBe(input);
    h.server.failing = null;
    h.server.cookie = bobEnded;
    show();
    await settle();
    expect(field(h).value).toBe('');
  });

  it('survives the expiry of its session, but not a sign-out from it', async () => {
    const h = await open('/signin', { cookie: ended });
    await h.type('#signin-handle', 'alice.test');
    h.server.cookie = null;
    show();
    await settle();
    expect(h.state.session.value).toBeNull();
    expect(field(h).value).toBe('alice.test');
    announceSignedOut(ended);
    await vi.waitFor(() => expect(h.state.reauthRequired.value).toBe(false));
    await settle();
    expect(field(h).value).toBe('');
  });
});

it('lets a page whose first read waited catch up when only the status of its session changed', async () => {
  const reads = (h: Harness, path: string) => h.server.sent.filter((sent) => sent === path).length;
  for (const [page, api, text] of [
    ['/settings/imports', '/api/v1/imports', 'alice-history'],
    ['/settings/links', '/api/v1/links', 'No music services are connected.'],
  ] as const) {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    const h = await open(page);
    await vi.waitFor(() => expect(h.visible()).toContain('Loading'));
    await settle();
    expect(reads(h, api)).toBe(0);
    delete (document as { hidden?: boolean }).hidden;
    h.server.cookie = { ...SESSION, status: 'reauth_required' };
    show();
    await vi.waitFor(() => expect(h.visible()).toContain(text));
    await settle();
    expect(reads(h, api)).toBe(1);
    expect(h.visible()).toContain('Sign in again before changing');
    render(null, h.root);
  }
});

describe.each([
  ['/settings/imports', '/api/v1/imports', '#import-username', 'Imports could not be updated.'],
  ['/settings/links', '/api/v1/links', '#listenbrainz-token', 'Connected services could not be updated.'],
  ['/settings/credentials', null, '#credential-label', 'Credentials could not be updated.'],
])('an action on %s that waited for a check which failed', (path, list, input, title) => {
  it('says that nothing was sent, through later reads, until it is dismissed or the next action', async () => {
    const h = await open(path);
    await h.type(input, 'typed');
    const fail = async () => {
      h.server.failing = 503;
      const release = h.hold();
      focus();
      h.submit(input);
      await settle();
      await release();
      await vi.waitFor(() => expect(h.visible()).toContain('Your sign-in could not be checked.'));
      h.server.failing = null;
      h.server.sent.length = 0;
      h.button('Try again')!.click();
      await settle();
      expect(h.reachable(input)).toBe(true);
    };
    await fail();
    if (list !== null) expect(h.server.sent).toContain(list);
    expect(h.visible()).toContain(title);
    expect(h.visible()).toContain('Your sign-in could not be checked, so nothing was sent. Try again.');
    expect(h.root.querySelector<HTMLInputElement>(input)!.value).toBe('typed');
    show();
    await settle();
    expect(h.visible()).toContain(title);
    h.button('Dismiss')!.click();
    await settle();
    expect(h.visible()).not.toContain(title);

    await fail();
    expect(h.visible()).toContain(title);
    expect(h.server.sent.filter((sent) => sent.startsWith('POST'))).toEqual([]);
    const release = h.hold();
    focus();
    h.submit(input);
    await settle();
    expect(h.visible()).not.toContain(title);
    await release();
    expect(h.server.sent.filter((sent) => sent.startsWith('POST'))).toHaveLength(1);
  });
});

it('says that a sharing choice was not sent when the check it waited for failed', async () => {
  const h = await open('/settings');
  const box = () => h.root.querySelector<HTMLInputElement>('.share-now-playing input')!;
  await vi.waitFor(() => expect(box().disabled).toBe(false));
  h.server.failing = 503;
  const release = h.hold();
  focus();
  box().click();
  await settle();
  await release();
  h.server.failing = null;
  h.button('Try again')!.click();
  await settle();
  expect(h.visible()).toContain(
    'Your sharing setting could not be saved. Your sign-in could not be checked, so nothing',
  );
  expect(box().checked).toBe(true);
});

describe.each([
  ['the feed', '/feed', /^\/api\/v1\/feed\/now-playing$/],
  ['the feed’s own card', '/feed', /^\/api\/v1\/users\/.*\/now-playing$/],
  ['one’s own profile', `/u/${DID}`, /^\/api\/v1\/users\/.*\/now-playing$/],
  ['another profile', `/u/${bob.did}`, /^\/api\/v1\/users\/.*\/now-playing$/],
  ['the links', '/settings/links', /^\/api\/v1\/links$/],
  ['the imports', '/settings/imports', /^\/api\/v1\/imports$/],
])('a return to %s', (_name, path, polled) => {
  it.each([
    ['the same session', SESSION],
    ['a later session of the same account', { ...SESSION, csrfToken: 'second-session' }],
    ['another account', { ...bob, did: 'did:plc:cccccccccccccccccccccccc' as Session['did'] }],
    ['the session only on a retry', null],
  ])('reads once, after the check has found %s', async (_found, next) => {
    const h = await open(path);
    await vi.waitFor(() => expect(h.server.sent.filter((sent) => polled.test(sent)).length).toBeGreaterThan(0));
    await settle();
    h.server.sent.length = 0;
    const reads = () => h.server.sent.filter((sent) => polled.test(sent));
    if (next === null) {
      h.server.failing = 503;
      show();
      await vi.waitFor(() => expect(h.visible()).toContain('Your sign-in could not be checked.'));
      await settle();
      expect(reads()).toEqual([]);
      h.server.failing = null;
      h.button('Try again')!.click();
    } else {
      h.server.cookie = next;
      const release = h.hold();
      show();
      window.dispatchEvent(new Event('focus'));
      await settle();
      expect(reads()).toEqual([]);
      await release();
    }
    await vi.waitFor(() => expect(reads()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(reads()).toHaveLength(1);
  });
});
