// "Remove this server's access" on /settings (#106, #115), in the real app wired to the cookie session as main.tsx
// does it, beside a server that ends the session as DELETE /api/v1/account/connection does.

import { render } from 'preact';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createWriteIntent } from '../../src/api/writes';
import { App } from '../../src/app';
import { OutboxService } from '../../src/components/outbox-service';
import { ServicesProvider } from '../../src/components/services';
import { type Session, SessionClient, sessionClient } from '../../src/session/client';
import { announceAccessRemoved, listenForSessionReady } from '../../src/session/reauth-channel';
import { createAppState, type ScrobbleDraftValues, setScrobbleDraft, setSession } from '../../src/state/store';
import { answerFor, watchReturns } from '../cookie-session';
import { settle } from '../settle';
import { DID, example, META, manualServices, SESSION } from './support';

const CONNECTION = '/api/v1/account/connection';
const bob: Session = {
  ...SESSION,
  did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb',
  handle: 'bob.test',
  username: 'bob',
  csrfToken: 'bob-csrf',
};
const OWN_ROWS = `atmusic:server-operations:${DID}`;
const BOB_ROWS = `atmusic:server-operations:${bob.did}`;
const INTENT = `atmusic:write-intent:${DID}/follow:somebody`;
const BOB_INTENT = `atmusic:write-intent:${bob.did}/follow:somebody`;
const DRAFT = 'atmusic:scrobble-draft';
const VALUES: ScrobbleDraftValues = {
  artist: 'Draft Artist',
  track: 'Draft Track',
  album: '',
  listenedAt: '2026-01-15T12:00:00',
  timeZone: 'UTC',
  durationSeconds: '',
  recordingMbid: '',
};
const REMOVED = 'This server’s access to your account was removed, and you are signed out.';
const refusal = (status: number, code: string, headers: Record<string, string> = {}) =>
  Response.json({ error: { code, message: 'refused', requestId: 'r1' } }, { status, headers });

async function open(session: Session = SESSION) {
  const server = {
    cookie: session as Session | null,
    /** Answers the removal instead of the server; undefined lets the server act. */
    removal: async (): Promise<Response | undefined> => undefined,
    /** The CSRF token of every removal that was sent. */
    removals: [] as (string | null)[],
    /** The answer to what the index does with the account; null answers 503. */
    indexing: 'current' as 'current' | 'recovering' | 'suppressed' | null,
    statusReads: [] as string[],
    polls: 0,
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input), 'https://music.test');
    const sender = server.cookie;
    if (pathname === '/api/v1/meta')
      return Response.json({ ...META, capabilities: [...META.capabilities, 'publication'] });
    if (pathname === '/api/v1/auth/session')
      return sender === null ? new Response(null, { status: 401 }) : Response.json(sender);
    if (pathname === '/api/v1/records/status') {
      const uri = new URL(String(input), 'https://music.test').searchParams.get('uri')!;
      server.statusReads.push(uri);
      if (server.indexing === null) return refusal(503, 'unavailable');
      const indexing = { state: server.indexing, caughtUp: false, lastIndexedAt: null, lagSeconds: null };
      return Response.json({ uri, state: 'unknown', indexing });
    }
    if (pathname === '/api/v1/feed') return Response.json({ ...example<object>('scrobble-page'), items: [] });
    if (pathname === CONNECTION) {
      const token = new Headers(init.headers).get('X-CSRF-Token');
      server.removals.push(token);
      expect(init.method).toBe('DELETE');
      const answer = await server.removal();
      if (answer !== undefined) return sender === null ? answer : answerFor(sender.did, answer);
      if (sender === null) return new Response(null, { status: 401 });
      if (token !== sender.csrfToken) return answerFor(sender.did, refusal(403, 'csrf_failed'));
      server.cookie = null;
      return answerFor(sender.did, new Response(null, { status: 204 }));
    }
    if (sender === null) return new Response(null, { status: 401 });
    if (pathname === '/api/v1/operations/op-1') server.polls++;
    if (pathname === '/api/v1/account') return answerFor(sender.did, Response.json({ shareNowPlaying: true }));
    return answerFor(sender.did, refusal(404, 'not_found'));
  });
  for (const did of [DID, bob.did]) {
    createWriteIntent(did, 'follow:somebody');
    sessionStorage.setItem(
      `atmusic:server-operations:${did}`,
      JSON.stringify([
        { id: 'op-1', did, kind: 'scrobble_create', uri: 'at://x', state: 'queued', seq: 1, dueAt: 1, attempts: 1 },
      ]),
    );
  }
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL('https://music.test/settings');
  const client = sessionClient();
  client.unauthorized();
  const state = createAppState();
  const unsubscribe = client.subscribe((session, reauthRequired, kind) =>
    setSession(state, session, null, { reauthRequired, kind }),
  );
  watchReturns();
  await client.refresh();
  setScrobbleDraft(state, VALUES);
  const { services, tick } = manualServices();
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
  const confirmation = () => root.querySelector<HTMLElement>('[data-confirm="remove-access"]');
  return {
    root,
    server,
    state,
    tick,
    button,
    confirmation,
    text: () => root.textContent ?? '',
    async ask() {
      await vi.waitFor(() => expect(button('Remove this server’s access…')).toBeDefined());
      await settle();
      button('Remove this server’s access…')!.click();
      await vi.waitFor(() => expect(confirmation()).not.toBeNull());
    },
  };
}

const kept = (keys: string[]) => keys.filter((key) => sessionStorage.getItem(key) !== null);
/** What this tab keeps for the account. */
const ALL = [OWN_ROWS, INTENT, DRAFT];
const stored = () => kept(ALL);
const BOBS = [BOB_ROWS, BOB_INTENT];

/** What the other tabs are told from now on. */
function overheard(): unknown[] {
  const messages: unknown[] = [];
  const channel = new BroadcastChannel('atmusic-session');
  channel.addEventListener('message', ({ data }) => messages.push(data));
  onTestFinished(() => channel.close());
  return messages;
}

it('removes access once however often it is confirmed, drops what the tab kept for the account, and says so once on the feed', async () => {
  const h = await open();
  await h.ask();
  expect(h.server.removals).toEqual([]);
  const copy = h.confirmation()!.textContent!;
  expect(copy).toContain('your sign-ins on every device');
  expect(copy).toContain('app passwords');
  expect(copy).toContain('scrobblers that use them stop working');
  expect(copy).toContain('this server’s connections to Last.fm and ListenBrainz, but not your accounts there');
  expect(copy).toContain('not started to send to your repository, such as a queued scrobble, are dropped');
  expect(copy).toContain('One that it has started can still finish if you sign in again');
  expect(copy).toContain('unfinished import stays stored here and can also continue then');
  expect(copy).toContain('remain in your repository as public records, and this site keeps showing them');
  expect(copy).toContain('provider may still list this app');
  expect(copy).toContain('cancel and stop indexing first, because removing access signs you out');
  expect(copy).toContain('download it first. This only works while indexing is on');
  expect(copy).not.toContain('did:');
  expect(h.confirmation()!.querySelector('a.export-link')?.getAttribute('href')).toContain(`/users/${DID}/export`);

  const answer = Promise.withResolvers<undefined>();
  h.server.removal = () => answer.promise;
  const confirm = h.button('Remove access')!;
  confirm.click();
  confirm.click();
  await settle();
  expect(h.button('Removing access…')?.disabled).toBe(true);
  expect(h.button('Cancel')?.disabled).toBe(true);
  expect(stored()).toEqual(ALL);
  const { polls } = h.server;
  expect(polls).toBeGreaterThan(0);

  answer.resolve(undefined);
  await vi.waitFor(() => expect(h.root.querySelector('.notice')?.textContent).toContain(REMOVED));
  expect(h.server.removals).toEqual([SESSION.csrfToken]);
  expect(location.pathname).toBe('/feed');
  expect(h.root.querySelector('.notice')?.getAttribute('role')).toBe('status');
  expect(h.root.querySelectorAll('.notice')).toHaveLength(1);
  expect(h.state.session.value).toBeNull();
  expect(h.state.scrobbleDraft.value).toBeNull();
  expect(h.root.querySelector('.session-identity')).toBeNull();
  expect(h.text()).not.toMatch(/alice|did:/);
  expect(stored()).toEqual([]);
  expect(kept(BOBS)).toEqual(BOBS);
  h.tick();
  await settle();
  expect(h.server.polls).toBe(polls);

  const link = (name: string) => [...h.root.querySelectorAll('nav a')].find((a) => a.textContent === name);
  (link('Settings') as HTMLElement).click();
  await vi.waitFor(() => expect(h.text()).toContain('Sign in to manage your settings.'));
  expect(h.text()).not.toContain(REMOVED);
  (link('Feed') as HTMLElement).click();
  await vi.waitFor(() => expect(h.root.querySelector('h1')?.textContent).toBe('Feed'));
  expect(h.text()).not.toContain(REMOVED);
});

it('says that the site no longer shows the account only when the server has just said so', async () => {
  const h = await open();
  const HIDDEN = 'This site does not show them, because indexing is turned off';
  const SHOWN = 'this site keeps showing them unless you have stopped indexing';
  const reopen = async () => {
    h.button('Cancel')!.click();
    await vi.waitFor(() => expect(h.confirmation()).toBeNull());
    const reads = h.server.statusReads.length;
    await h.ask();
    await vi.waitFor(() => expect(h.server.statusReads.length).toBeGreaterThan(reads));
    await settle();
    return h.confirmation()!.textContent!;
  };
  await h.ask();
  // An account whose first snapshot is still out has no profile yet, and is not hidden.
  h.server.indexing = 'recovering';
  expect(await reopen()).toContain(SHOWN);
  h.server.indexing = 'suppressed';
  const hidden = await reopen();
  expect(hidden).toContain(HIDDEN);
  expect(hidden).not.toContain(SHOWN);
  for (const answer of [null, 'current'] as const) {
    h.server.indexing = answer;
    const shown = await reopen();
    expect(shown).toContain(SHOWN);
    expect(shown).not.toContain(HIDDEN);
  }
  expect(new Set(h.server.statusReads)).toEqual(new Set([`at://${DID}/com.example.atmusic.settings/self`]));
});

it('moves the focus to the question, and back to the button on cancel, which sends nothing', async () => {
  const h = await open();
  await h.ask();
  expect(document.activeElement).toBe(h.confirmation()!.querySelector('legend'));
  h.button('Cancel')!.click();
  await vi.waitFor(() => expect(h.confirmation()).toBeNull());
  expect(document.activeElement).toBe(h.button('Remove this server’s access…'));
  await settle();
  expect(h.server.removals).toEqual([]);
  expect(stored()).toEqual(ALL);
  expect(h.text()).toContain('Signed in as');
});

it.each([
  [
    'a 429',
    async () => refusal(429, 'rate_limited', { 'retry-after': '29' }),
    'Too many requests. Try again in 29 seconds.',
  ],
  ['a 500', async () => refusal(500, 'internal'), 'Something went wrong.'],
  ['a 200', async () => Response.json({}), 'Something went wrong.'],
  [
    'a lost connection',
    () => Promise.reject(new TypeError('offline')),
    'The server could not be reached. Check your connection.',
  ],
])('stays and claims nothing after %s, and can be retried', async (_name, removal, why) => {
  const h = await open();
  await h.ask();
  h.server.removal = removal;
  h.button('Remove access')!.click();
  await vi.waitFor(() => expect(h.confirmation()!.querySelector('[role="alert"]')).not.toBeNull());
  await settle();
  expect(h.confirmation()!.querySelector('[role="alert"]')!.textContent).toBe(
    `It is not confirmed that access was removed.${why}`,
  );
  expect(location.pathname).toBe('/settings');
  expect(h.text()).toContain('Signed in as');
  expect(h.text()).not.toContain(REMOVED);
  expect(stored()).toEqual(ALL);
  expect(document.activeElement).toBe(h.button('Try again'));
  const { polls } = h.server;
  h.tick();
  await settle();
  expect(h.server.polls).toBe(polls + 1);

  h.server.removal = async () => undefined;
  h.button('Try again')!.click();
  await vi.waitFor(() => expect(h.text()).toContain(REMOVED));
  expect(h.server.removals).toHaveLength(2);
  expect(stored()).toEqual([]);
});

it('treats a session the server no longer knows as ended and nothing more', async () => {
  const h = await open();
  await h.ask();
  const messages = overheard();
  h.server.cookie = null;
  h.button('Remove access')!.click();
  await vi.waitFor(() => expect(h.root.querySelector('[data-state="access-unconfirmed"]')).not.toBeNull());
  await settle();
  expect(h.root.querySelector('[data-state="access-unconfirmed"]')?.textContent).toContain(
    'it is not confirmed that this server’s access was removed',
  );
  expect(location.pathname).toBe('/settings');
  expect(h.text()).not.toContain(REMOVED);
  expect(h.state.session.value).toBeNull();
  expect(h.state.reauthRequired.value).toBe(true);
  expect(stored()).toEqual(ALL);
  expect(h.state.scrobbleDraft.value?.values).toEqual(VALUES);
  expect(messages).toEqual([]);
  expect(h.server.removals).toHaveLength(1);
});

it('leaves a newer session of the account alone when the removal is answered with a 401', async () => {
  const renewed = { ...SESSION, csrfToken: 'renewed' };
  const h = await open();
  await h.ask();
  const messages = overheard();
  const answer = Promise.withResolvers<Response>();
  h.server.removal = () => answer.promise;
  h.button('Remove access')!.click();
  await vi.waitFor(() => expect(h.server.removals).toHaveLength(1));
  h.server.cookie = renewed;
  await sessionClient().refresh();
  answer.resolve(new Response(null, { status: 401 }));
  await vi.waitFor(() => expect(h.button('Try again')).toBeDefined());
  await settle();
  expect(h.state.session.value).toEqual(renewed);
  expect(h.text()).not.toContain(REMOVED);
  expect(stored()).toEqual(ALL);
  expect(h.state.scrobbleDraft.value?.values).toEqual(VALUES);
  expect(messages).toEqual([]);
});

it('asks once for the token of the session that replaced this one, and never removes the access of another account', async () => {
  const renewed = { ...SESSION, csrfToken: 'renewed' };
  const same = await open();
  await same.ask();
  same.server.cookie = renewed;
  same.button('Remove access')!.click();
  await vi.waitFor(() => expect(same.text()).toContain(REMOVED));
  expect(same.server.removals).toEqual([SESSION.csrfToken, 'renewed']);

  const refused = await open();
  await refused.ask();
  refused.server.removal = async () => refusal(403, 'csrf_failed');
  refused.button('Remove access')!.click();
  await vi.waitFor(() => expect(refused.button('Try again')).toBeDefined());
  expect(refused.server.removals).toHaveLength(2);

  const other = await open();
  await other.ask();
  other.server.cookie = bob;
  other.button('Remove access')!.click();
  await vi.waitFor(() => expect(other.text()).toContain('@bob.test'));
  await settle();
  expect(other.server.removals).toEqual([SESSION.csrfToken]);
  expect(other.server.cookie).toBe(bob);
  expect(other.text()).not.toContain(REMOVED);
});

it('clears this tab where there is no BroadcastChannel to tell it', async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  const h = await open();
  await h.ask();
  h.button('Remove access')!.click();
  await vi.waitFor(() => expect(h.text()).toContain(REMOVED));
  expect(stored()).toEqual([]);
});

it('is offered to an account that has to sign in again', async () => {
  const h = await open({ ...SESSION, status: 'reauth_required' });
  await h.ask();
  h.button('Remove access')!.click();
  await vi.waitFor(() => expect(h.text()).toContain(REMOVED));
});

it.each([
  ['the same session', SESSION],
  ['a newer session of the account', { ...SESSION, csrfToken: 'newer' }],
])('shows signed out and drops the account’s data when another tab removed access in %s', async (_name, ended) => {
  const h = await open();
  await vi.waitFor(() => expect(h.text()).toContain('Signed in as'));
  await settle();
  expect(stored()).toEqual(ALL);
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  onTestFinished(() => void delete (document as { hidden?: boolean }).hidden);
  h.server.cookie = null;
  announceAccessRemoved(ended);
  await vi.waitFor(() => expect(h.text()).toContain('Sign in to manage your settings.'));
  expect(h.text()).not.toContain('Your session has ended');
  expect(h.text()).not.toMatch(/alice/);
  expect(h.state.scrobbleDraft.value).toBeNull();
  expect(stored()).toEqual([]);
  expect(kept(BOBS)).toEqual(BOBS);
});

it('drops only the data of the account whose access another tab removed, while another account is signed in', async () => {
  const h = await open(bob);
  await vi.waitFor(() => expect(h.text()).toContain('Signed in as'));
  announceAccessRemoved(SESSION);
  await vi.waitFor(() => expect(kept([OWN_ROWS, INTENT])).toEqual([]));
  await settle();
  expect(h.text()).toContain('@bob.test');
  expect(kept([...BOBS, DRAFT])).toEqual([...BOBS, DRAFT]);
  expect(h.state.scrobbleDraft.value?.values).toEqual(VALUES);
});

it('drops the draft of an expired session when another tab removed access', async () => {
  const h = await open();
  h.server.cookie = null;
  await sessionClient().refresh();
  expect(h.state.reauthRequired.value).toBe(true);
  expect(h.state.scrobbleDraft.value).not.toBeNull();
  expect(stored()).toEqual(ALL);
  announceAccessRemoved(SESSION);
  await vi.waitFor(() => expect(stored()).toEqual([]));
  expect(h.state.scrobbleDraft.value).toBeNull();
});

it('drops the stored draft of the account, and no other, in a tab that has known no session', async () => {
  onTestFinished(() => sessionStorage.clear());
  onTestFinished(listenForSessionReady(new SessionClient({ fetch: async () => new Response(null, { status: 401 }) })));
  const draftOf = (session: Session) => {
    const state = createAppState();
    setSession(state, session);
    setScrobbleDraft(state, VALUES);
  };
  draftOf(SESSION);
  announceAccessRemoved(SESSION);
  await vi.waitFor(() => expect(sessionStorage.getItem(DRAFT)).toBeNull());
  draftOf(bob);
  createWriteIntent(DID, 'follow:somebody');
  announceAccessRemoved(SESSION);
  await vi.waitFor(() => expect(sessionStorage.getItem(INTENT)).toBeNull());
  expect(sessionStorage.getItem(DRAFT)).not.toBeNull();
});

it('never shows the account in a hidden tab whose first session read was out when another tab removed access', async () => {
  const answers: ((response: Response) => void)[] = [];
  const client = new SessionClient({ fetch: () => new Promise((resolve) => answers.push(resolve)) });
  onTestFinished(listenForSessionReady(client));
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  onTestFinished(() => void delete (document as { hidden?: boolean }).hidden);
  const published: (Session | null)[] = [];
  client.subscribe((session) => published.push(session));
  const first = client.getSession();
  announceAccessRemoved(SESSION);
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[0]!(Response.json(SESSION));
  await settle();
  answers[1]!(new Response(null, { status: 401 }));
  expect(await first).toBeNull();
  expect(published).toEqual([null]);
});

it('stores no change that the server accepted just before access was removed', async () => {
  const h = await open();
  await h.ask();
  const outbox = new OutboxService(SESSION, META.lexiconPrefix!);
  const accepted = Promise.withResolvers<Response>();
  const { fetch } = globalThis;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith('/api/v1/follows/') ? accepted.promise : fetch(input, init),
  );
  const follow = outbox.follow(bob.did);
  await settle();
  h.button('Remove access')!.click();
  await vi.waitFor(() => expect(h.text()).toContain(REMOVED));
  const at = '2026-01-15T12:00:00Z';
  accepted.resolve(
    answerFor(
      DID,
      Response.json({
        operation: {
          id: 'op-2',
          kind: 'follow.put',
          origin: 'web',
          state: 'queued',
          attempts: 0,
          createdAt: at,
          updatedAt: at,
        },
      }),
    ),
  );
  await follow;
  expect(stored()).toEqual([]);
});
