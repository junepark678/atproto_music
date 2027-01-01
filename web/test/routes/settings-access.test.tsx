// "Remove this server's access" on /settings (#106, #115), in the real app wired to the cookie session as main.tsx
// does it, beside a server that ends the session as DELETE /api/v1/account/connection does.

import { render } from 'preact';
import { expect, it, onTestFinished, vi } from 'vitest';
import { App } from '../../src/app';
import { OutboxService } from '../../src/components/outbox-service';
import { ServicesProvider } from '../../src/components/services';
import { type Session, sessionClient } from '../../src/session/client';
import { announceAccessRemoved } from '../../src/session/reauth-channel';
import { createAppState, setScrobbleDraft, setSession } from '../../src/state/store';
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
const INTENT = 'atmusic:write-intent:follow:somebody';
const DRAFT = 'atmusic:scrobble-draft';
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
    polls: 0,
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input), 'https://music.test');
    const sender = server.cookie;
    if (pathname === '/api/v1/meta')
      return Response.json({ ...META, capabilities: [...META.capabilities, 'publication'] });
    if (pathname === '/api/v1/auth/session')
      return sender === null ? new Response(null, { status: 401 }) : Response.json(sender);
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
  for (const did of [DID, bob.did])
    sessionStorage.setItem(
      `atmusic:server-operations:${did}`,
      JSON.stringify([
        { id: 'op-1', did, kind: 'scrobble_create', uri: 'at://x', state: 'queued', seq: 1, dueAt: 1, attempts: 1 },
      ]),
    );
  sessionStorage.setItem(INTENT, 'key-1');
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL('https://music.test/settings');
  const client = sessionClient();
  client.unauthorized();
  const state = createAppState();
  const unsubscribe = client.subscribe((session, reauthRequired, kind) =>
    setSession(state, session, null, { reauthRequired, kind }),
  );
  watchReturns();
  await client.refresh();
  setScrobbleDraft(state, {
    artist: 'Draft Artist',
    track: 'Draft Track',
    album: '',
    listenedAt: '2026-01-15T12:00:00',
    timeZone: 'UTC',
    durationSeconds: '',
    recordingMbid: '',
  });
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

/** What this tab keeps for the account. */
const stored = () => [OWN_ROWS, INTENT, DRAFT].filter((key) => sessionStorage.getItem(key) !== null);
const ALL = [OWN_ROWS, INTENT, DRAFT];

it('removes access once however often it is confirmed, drops what the tab kept for the account, and says so once on the feed', async () => {
  const h = await open();
  await h.ask();
  expect(h.server.removals).toEqual([]);
  const copy = h.confirmation()!.textContent!;
  expect(copy).toContain('your sign-ins on every device');
  expect(copy).toContain('app passwords');
  expect(copy).toContain('linked Last.fm and ListenBrainz accounts');
  expect(copy).toContain('Scrobblers that use them stop working');
  expect(copy).toContain('not sent to your repository yet');
  expect(copy).toContain('remain in your repository as public records, and this site keeps showing them');
  expect(copy).toContain('provider may still list this app');
  expect(copy).toContain('To hide them here as well, cancel, stop indexing and wait');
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
  expect(sessionStorage.getItem(BOB_ROWS)).not.toBeNull();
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

it('treats a session the server no longer knows as signed out, without claiming that access was removed', async () => {
  const h = await open();
  await h.ask();
  h.server.cookie = null;
  h.button('Remove access')!.click();
  await vi.waitFor(() => expect(h.root.querySelector('[data-state="access-unconfirmed"]')).not.toBeNull());
  await settle();
  expect(h.root.querySelector('[data-state="access-unconfirmed"]')?.textContent).toContain('You are signed out');
  expect(location.pathname).toBe('/settings');
  expect(h.text()).not.toContain(REMOVED);
  expect(h.text()).not.toContain('Your session has ended');
  expect(h.state.session.value).toBeNull();
  expect(stored()).toEqual([]);
  expect(h.server.removals).toHaveLength(1);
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
  expect(sessionStorage.getItem(BOB_ROWS)).not.toBeNull();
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
