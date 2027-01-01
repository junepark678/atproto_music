import type { Meta, Statistics } from '@atmusic/core/api-types';
import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { App } from '../../src/app';
import { followView } from '../../src/components/follow-button';
import type { OutboxService } from '../../src/components/outbox-service';
import { type ScreenServices, ServicesProvider } from '../../src/components/services';
import type { OutboxOperation } from '../../src/outbox/overlay';
import { type Session, sessionClient } from '../../src/session/client';
import { AppStateContext, createAppState, setSession } from '../../src/state/store';
import { signIn, stubServer } from '../cookie-session';
import { DID, example, META, manualServices, mountOwned, ownTest, SESSION, settleRouteImport } from './support';

/** The owner's profile page with every profile read held until the test answers it with a handle. */
async function mountOwnProfile(signal: AbortSignal) {
  const held: Array<(handle: string | null, status?: number) => Promise<void>> = [];
  const app = mountOwned(ownTest(signal), `/u/${DID}`, async (input) => {
    if (!new URL(String(input), 'https://music.test').pathname.endsWith('/profile')) return undefined;
    return new Promise<Response>((resolve) => {
      held.push(async (handle, status = 200) => {
        resolve(Response.json({ ...example<Record<string, unknown>>('profile'), did: DID, handle }, { status }));
        await new Promise((done) => setTimeout(done, 20));
      });
    });
  });
  setSession(app.state, { ...SESSION, handle: null });
  await settleRouteImport();
  // The profile screen's read, then the identity hook's.
  await vi.waitFor(() => expect(held).toHaveLength(2));
  return {
    ...app,
    held,
    heading: () => app.root.querySelector('.profile-header h1')?.textContent,
    shell: () => app.root.querySelector('.session-identity .handle')?.textContent,
  };
}

const VISITOR: Session = {
  ...SESSION,
  did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' as Session['did'],
  handle: 'bob.test' as Session['handle'],
  username: 'bob',
};

/** Alice's profile on a deployment with publication, first seen by an anonymous viewer. */
async function mountPublishingProfile(signal: AbortSignal) {
  const owner = ownTest(signal);
  const meta: Meta = { ...META, capabilities: [...META.capabilities, 'publication'] };
  const api = new ApiClient({
    fetch: owner.wrapFetch(async (input) => {
      const path = new URL(String(input), 'https://music.test').pathname;
      if (path === '/api/v1/meta') return Response.json(meta);
      if (path.endsWith('/profile')) return Response.json(example('profile'));
      if (path.endsWith('/stats')) return Response.json(example('stats'));
      if (path.endsWith('/scrobbles')) return Response.json(example('scrobble-page'));
      if (path.endsWith('/following')) return Response.json(example('follow-page'));
      return Response.json({ error: { code: 'not_found', message: 'not found', requestId: 'test' } }, { status: 404 });
    }),
  });
  const state = createAppState({ api });
  state.meta.value = meta;
  const outbox = {
    did: DID,
    session: SESSION,
    refresh: vi.fn(async () => undefined),
    list: vi.fn(async () => []),
    subscribe: vi.fn(() => () => undefined),
  } as unknown as OutboxService;
  const mutableOutbox = outbox as unknown as { did: string; session: Session };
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
  owner.setUrl(`/u/${DID}`);
  const root = document.createElement('div');
  const ownedRoot = owner.registerRoot(root);
  ownedRoot.mount(
    <AppStateContext.Provider value={state}>
      <ServicesProvider value={services}>
        <App state={state} loadMetaOnMount={false} />
      </ServicesProvider>
    </AppStateContext.Provider>,
  );
  await settleRouteImport();
  await vi.waitFor(() => expect(root.querySelector('.profile-header')).not.toBeNull());
  // owner cleanup also owns this hand-rendered root.
  return {
    root,
    signInAs(session: Session) {
      mutableOutbox.did = session.did;
      mutableOutbox.session = session;
      state.session.value = session;
    },
  };
}

describe('web/test/routes/profile.test.tsx', () => {
  it('the owner’s heading keeps the newest handle when an older profile read answers last', async ({ signal }) => {
    const { held, heading, shell, cleanup } = await mountOwnProfile(signal);
    await held[1]!('current.test');
    await held[0]!('former.test');
    expect(heading()).toBe('@current.test');
    expect(shell()).toBe('@current.test');
    cleanup();
  });

  it('the owner’s heading follows a newest response without a handle', async ({ signal }) => {
    const { held, heading, shell, cleanup } = await mountOwnProfile(signal);
    await held[1]!(null);
    await held[0]!('former.test');
    expect(heading()).toBe('Unknown account');
    expect(shell()).toBe('your account');
    cleanup();
  });

  it('the owner’s heading follows the profile read of a refreshed session', async ({ signal }) => {
    const { state, held, heading, shell, cleanup } = await mountOwnProfile(signal);
    await held[0]!('former.test');
    expect(heading()).toBe('@former.test');
    setSession(state, { ...SESSION, handle: null, csrfToken: 'csrf-refreshed' });
    await vi.waitFor(() => expect(held).toHaveLength(3));
    await held[2]!('current.test');
    expect(heading()).toBe('@current.test');
    expect(shell()).toBe('@current.test');
    await held[1]!('former.test');
    expect(heading()).toBe('@current.test');
    cleanup();
  });

  it('the owner’s heading never takes the handle an earlier session asked for', async ({ signal }) => {
    const { root, state, held, heading, cleanup } = await mountOwnProfile(signal);
    setSession(state, { ...SESSION, handle: null, csrfToken: 'csrf-refreshed' });
    await vi.waitFor(() => expect(held).toHaveLength(3));
    await held[0]!('former.test');
    expect(heading()).toBe('Profile');
    expect(root.textContent).not.toContain('former.test');
    await held[2]!('current.test');
    expect(heading()).toBe('@current.test');
    cleanup();
  });

  it('the owner’s heading is neutral after a session replacement until a current answer arrives', async ({
    signal,
  }) => {
    const { state, held, heading, cleanup } = await mountOwnProfile(signal);
    await held[0]!('former.test');
    await held[1]!('former.test');
    expect(heading()).toBe('@former.test');
    setSession(state, { ...SESSION, handle: null, csrfToken: 'csrf-refreshed' });
    await vi.waitFor(() => expect(held).toHaveLength(3));
    expect(heading()).toBe('Profile');
    await held[2]!(null, 503);
    expect(heading()).toBe('Profile');
    cleanup();
  });

  it('renders the indexed profile and its reads from the Node AppView routes', async ({ signal }) => {
    const owner = ownTest(signal);
    const app = mountOwned(owner, `/u/${DID}`);
    await settleRouteImport();
    await vi.waitFor(() => expect(app.root.querySelector('.profile-header')).not.toBeNull());
    expect(app.requests.some((path) => path.endsWith(`/api/v1/users/${DID}/profile`))).toBe(true);
    expect(app.root.querySelector('[data-count="scrobbles"]')).not.toBeNull();
    app.cleanup();
  });

  it('stats window switch fetches the requested window and renders the server-ranked top lists', async ({ signal }) => {
    const owner = ownTest(signal);
    const requested: string[] = [];
    const app = mountOwned(owner, `/u/${DID}`, async (input) => {
      const url = new URL(String(input), 'https://music.test');
      if (url.pathname === '/api/v1/meta') return Response.json(META);
      if (url.pathname.endsWith('/stats')) {
        requested.push(url.searchParams.get('window') ?? 'all');
        const stats = example<Statistics>('stats');
        return Response.json({
          ...stats,
          window: url.searchParams.get('window') ?? 'all',
          totalScrobbles: 7,
          topTracks: [
            {
              artist: 'Björk',
              track: 'Jóga',
              scrobbleCount: 7,
              recordingMbid: '3f2f7f3e-3c1d-4b9e-9a39-1f3a7c5b2d10',
            },
          ],
          topAlbums: [
            {
              artist: 'Björk',
              album: 'Homogenic',
              scrobbleCount: 7,
              releaseMbid: 'd2e7a5b1-1c3f-4b8e-9a6d-0f1e2d3c4b5a',
            },
          ],
          topArtists: [
            {
              artist: 'Server ranked artist',
              scrobbleCount: 7,
              artistMbid: '87c5dedd-371d-4a53-9f7f-80522fb7f3cb',
            },
          ],
        });
      }
      return undefined;
    });
    await settleRouteImport();
    await vi.waitFor(() => expect(app.root.textContent).toContain('Jóga'));
    app.root.querySelector<HTMLButtonElement>('[data-window="7d"]')!.click();
    await vi.waitFor(() => expect(requested).toContain('7d'));
    await vi.waitFor(() => expect(app.root.textContent).toContain('Server ranked artist'));
    expect(app.root.textContent).toContain('7 scrobbles');
    expect(app.root.querySelector('.top-artists a')?.getAttribute('href')).toBe(
      'https://musicbrainz.org/artist/87c5dedd-371d-4a53-9f7f-80522fb7f3cb',
    );
    expect(app.root.querySelector('.top-artists a')?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(app.root.querySelector('.top-tracks a')?.getAttribute('href')).toBe(
      'https://musicbrainz.org/recording/3f2f7f3e-3c1d-4b9e-9a39-1f3a7c5b2d10',
    );
    expect(app.root.querySelector('.top-albums a')?.getAttribute('href')).toBe(
      'https://musicbrainz.org/release/d2e7a5b1-1c3f-4b8e-9a6d-0f1e2d3c4b5a',
    );
    app.cleanup();
  });

  it('a refreshed verified handle updates on the same DID route', async ({ signal }) => {
    const owner = ownTest(signal);
    let reads = 0;
    let historyReads = 0;
    const profile = example<Record<string, unknown>>('profile');
    const page = example<{ items: Array<Record<string, unknown>> }>('scrobble-page');
    const items = ['r03', 'r02', 'r01'].map((rkey) => ({
      ...page.items[0],
      uri: `at://${DID}/com.example.atmusic.scrobble/${rkey}`,
    }));
    const app = mountOwned(owner, `/u/${DID}`, async (input) => {
      const url = new URL(String(input), 'https://music.test');
      if (url.pathname.endsWith('/scrobbles')) {
        historyReads++;
        return Response.json({ ...page, items });
      }
      if (url.pathname.endsWith('/profile')) {
        reads++;
        return Response.json({ ...profile, handle: reads === 1 ? 'alice.test' : 'new-alice.test' });
      }
      return undefined;
    });
    await settleRouteImport();
    await vi.waitFor(() => expect(app.root.textContent).toContain('@alice.test'));
    const history = () =>
      [...app.root.querySelectorAll('ol[aria-label="Listening history"] > li')].map((li) =>
        li.getAttribute('data-uri'),
      );
    await vi.waitFor(() => expect(history()).toHaveLength(items.length));
    const before = history();
    expect(before).toEqual(items.map((item) => item.uri));
    app.root.querySelector<HTMLButtonElement>('button')!.click();
    await vi.waitFor(() => expect(app.root.textContent).toContain('@new-alice.test'));
    expect(window.location.pathname).toBe(`/u/${DID}`);
    await new Promise((done) => setTimeout(done, 20));
    expect(history()).toEqual(before);
    expect(historyReads).toBe(1);
    app.cleanup();
  });

  it('recordless profiles show explicit empty history and unknown DIDs show not found', async ({ signal }) => {
    const owner = ownTest(signal);
    const profile = example<Record<string, unknown>>('profile');
    const stats = example<Statistics>('stats');
    const app = mountOwned(owner, `/u/${DID}`, async (input) => {
      const url = new URL(String(input), 'https://music.test');
      if (url.pathname.endsWith('/profile')) return Response.json({ ...profile, totalScrobbles: 0 });
      if (url.pathname.endsWith('/stats'))
        return Response.json({ ...stats, totalScrobbles: 0, topArtists: [], topTracks: [], topAlbums: [] });
      if (url.pathname.endsWith('/scrobbles'))
        return Response.json({ ...example('scrobble-page'), items: [], nextCursor: null });
      return undefined;
    });
    await settleRouteImport();
    await vi.waitFor(() => expect(app.root.textContent).toContain('No scrobbles yet'));
    expect(app.root.textContent).toContain('No scrobbles in this window');
    app.cleanup();

    const unknown = mountOwned(owner, `/u/${DID}`, async (input) => {
      const url = new URL(String(input), 'https://music.test');
      if (url.pathname.endsWith('/profile'))
        return Response.json(
          { error: { code: 'not_found', message: 'not found', requestId: '00000000-0000-4000-8000-000000000001' } },
          { status: 404 },
        );
      return undefined;
    });
    await settleRouteImport();
    await vi.waitFor(() => expect(unknown.root.textContent).toContain('Profile not found'));
    expect(unknown.root.textContent).not.toContain('0 scrobbles');
    unknown.cleanup();
  });

  it('follow is confirmed only after indexing and a failed unfollow never claims removal', () => {
    const op: OutboxOperation = {
      id: 'op-follow',
      did: SESSION.did,
      kind: 'follow_create',
      uri: `at://${SESSION.did}/com.example.atmusic.follow/r01`,
      subject: DID,
      state: 'queued',
      seq: 1,
      dueAt: Date.now(),
      attempts: 0,
      notified: true,
      polls: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const pending = followView({ viewer: SESSION.did, subject: DID, ops: [op], edge: false });
    expect(pending.status).toContain('Follow queued');
    expect(pending.action).toBeNull();
    op.state = 'indexed';
    op.dueAt = null;
    expect(followView({ viewer: SESSION.did, subject: DID, ops: [op], edge: true }).status).toContain(
      'Following (confirmed)',
    );
    op.kind = 'follow_delete';
    op.state = 'failed';
    op.failureCode = 'upstream_error';
    const failed = followView({ viewer: SESSION.did, subject: DID, ops: [op], edge: true });
    expect(failed.status).toContain('follow record was not removed');
    expect(failed.status).toContain('still follow');
    expect(failed.action).toBe('unfollow');

    const unknown = followView({ viewer: SESSION.did, subject: DID, ops: null, edge: 'unknown' });
    expect(unknown.status).toContain('Could not check whether you follow this account');
    expect(unknown.action).toBeNull();
    expect(unknown.recheck).toBe(true);

    op.kind = 'follow_create';
    op.state = 'published';
    op.dueAt = null;
    const stoppedFollow = followView({ viewer: SESSION.did, subject: DID, ops: [op], edge: false });
    expect(stoppedFollow.status).toContain('the index has not confirmed it yet');
    expect(stoppedFollow.action).toBe('follow');
    op.kind = 'follow_delete';
    const stoppedUnfollow = followView({ viewer: SESSION.did, subject: DID, ops: [op], edge: true });
    expect(stoppedUnfollow.action).toBe('unfollow');
  });

  it('following another person stays pending until the index confirms it, and a failed unfollow keeps the follow and can be retried', async ({
    signal,
  }) => {
    const bob = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
    const follow = `at://${SESSION.did}/com.example.atmusic.follow/fbob`;
    const profile = example<Record<string, unknown>>('profile');
    const followPage = example<{ items: Array<Record<string, unknown>> }>('follow-page');
    /** What the AppView has indexed. */
    let followed = false;
    let operation: Record<string, unknown> = {};
    let recordState = 'unknown';
    const writes: Array<{ method: string; key: string }> = [];
    const owner = ownTest(signal);
    sessionStorage.clear();
    sessionClient().unauthorized();
    stubServer(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = decodeURIComponent(new URL(String(input), 'https://music.test').pathname);
      if (path === `/api/v1/follows/${bob}`) {
        writes.push({ method: init.method ?? '', key: new Headers(init.headers).get('Idempotency-Key') ?? '' });
        recordState = 'unknown';
        operation = {
          id: `op-${writes.length}`,
          kind: init.method === 'PUT' ? 'follow.put' : 'follow.delete',
          origin: 'web',
          state: 'queued',
          attempts: 0,
          createdAt: '2026-01-15T12:00:00Z',
          updatedAt: '2026-01-15T12:00:00Z',
        };
        return Response.json({ operation }, { status: 202 });
      }
      if (path === `/api/v1/operations/${operation.id}`) return Response.json(operation);
      if (path === '/api/v1/records/status') return Response.json({ uri: follow, state: recordState });
      throw new Error(`unexpected request ${path}`);
    });
    const { services, tick, active } = manualServices();
    const app = mountOwned(
      owner,
      `/u/${bob}`,
      async (input) => {
        const path = new URL(String(input), 'https://music.test').pathname;
        if (path === '/api/v1/meta')
          return Response.json({ ...META, capabilities: [...META.capabilities, 'publication'] });
        if (path.endsWith('/profile'))
          return Response.json({ ...profile, did: bob, handle: 'bob.test', followerCount: followed ? 1 : 0 });
        if (path.endsWith('/following'))
          return Response.json({
            ...followPage,
            items: followed ? [{ ...followPage.items[0], did: SESSION.did, subject: bob }] : [],
            nextCursor: null,
          });
        return undefined;
      },
      services,
    );
    await signIn(SESSION, app.state);
    await settleRouteImport();
    const status = () => app.root.querySelector('.follow-status')?.textContent;
    const buttons = () => [...app.root.querySelectorAll<HTMLButtonElement>('.follow-control button')];
    const labels = () => buttons().map((button) => button.textContent);
    const followers = () => app.root.querySelector('[data-count="followers"]')?.textContent;
    const poll = async () => {
      await vi.waitFor(() => expect(active()).toBeGreaterThan(0));
      tick();
      await new Promise((done) => setTimeout(done, 20));
    };
    await vi.waitFor(() => expect(status()).toBe('Not following'));
    expect(labels()).toEqual(['Follow']);

    buttons()[0]!.click();
    await vi.waitFor(() => expect(status()).toBe('Follow queued'));
    await poll();
    expect([status(), labels(), followers()]).toEqual(['Follow queued', [], '0']);
    operation = { ...operation, state: 'succeeded', uri: follow };
    await poll();
    expect([status(), labels(), followers()]).toEqual(['Follow published to your PDS; waiting for the index', [], '0']);
    recordState = 'indexed';
    followed = true;
    await poll();
    await vi.waitFor(() => expect(followers()).toBe('1'));
    expect([status(), labels()]).toEqual(['Following (confirmed)', ['Unfollow']]);

    buttons()[0]!.click();
    await vi.waitFor(() => expect(status()).toBe('Unfollow queued'));
    operation = { ...operation, state: 'failed', error: 'remote_invalid' };
    await poll();
    const failure =
      'Unfollow failed (remote_invalid). Your follow record was not removed; you still follow this account.';
    await vi.waitFor(() => expect(active()).toBe(0));
    expect([status(), labels(), followers()]).toEqual([failure, ['Unfollow'], '1']);

    buttons()[0]!.click();
    await vi.waitFor(() => expect(status()).toBe('Unfollow queued'));
    operation = { ...operation, state: 'succeeded', uri: follow };
    recordState = 'absent';
    followed = false;
    await poll();
    await vi.waitFor(() => expect(followers()).toBe('0'));
    expect([status(), labels()]).toEqual(['Not following (unfollow confirmed)', ['Follow']]);

    expect(writes.map(({ method }) => method)).toEqual(['PUT', 'DELETE', 'DELETE']);
    expect(new Set(writes.map(({ key }) => key)).size).toBe(3);
    app.cleanup();
    await services.closeOutbox();
    sessionStorage.clear();
    sessionClient().unauthorized();
  });

  it("a scrobble whose index confirmation stopped reads as not confirmed in the owner's history, not as waiting", async ({
    signal,
  }) => {
    const owner = ownTest(signal);
    const meta: Meta = { ...META, capabilities: [...META.capabilities, 'publication'] };
    const stats = example<Statistics>('stats');
    const api = new ApiClient({
      fetch: owner.wrapFetch(async (input) => {
        const path = new URL(String(input), 'https://music.test').pathname;
        if (path === '/api/v1/meta') return Response.json(meta);
        if (path.endsWith('/profile')) return Response.json(example('profile'));
        if (path.endsWith('/stats')) return Response.json(stats);
        if (path.endsWith('/scrobbles'))
          return Response.json({ ...example('scrobble-page'), items: [], nextCursor: null });
        if (path.endsWith('/following')) return Response.json(example('follow-page'));
        return Response.json(
          { error: { code: 'not_found', message: 'not found', requestId: 'test' } },
          { status: 404 },
        );
      }),
    });
    const state = createAppState({ api });
    state.meta.value = meta;
    state.session.value = SESSION;
    const op: OutboxOperation = {
      id: 'op-stopped-scrobble',
      did: SESSION.did,
      kind: 'scrobble_create',
      uri: `at://${SESSION.did}/com.example.atmusic.scrobble/r01`,
      record: {
        $type: 'com.example.atmusic.scrobble',
        artist: 'Björk',
        track: 'Jóga',
        listenedAt: '2026-01-15T11:00:00Z',
      },
      state: 'published',
      seq: 1,
      dueAt: null,
      attempts: 1,
      notified: true,
      polls: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const outbox = {
      did: DID,
      session: SESSION,
      refresh: vi.fn(async () => undefined),
      list: vi.fn(async () => [op]),
      subscribe: vi.fn(() => () => undefined),
    } as unknown as OutboxService;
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
    owner.setUrl(`/u/${DID}`);
    const root = document.createElement('div');
    const ownedRoot = owner.registerRoot(root);
    ownedRoot.mount(
      <AppStateContext.Provider value={state}>
        <ServicesProvider value={services}>
          <App state={state} loadMetaOnMount={false} />
        </ServicesProvider>
      </AppStateContext.Provider>,
    );
    await settleRouteImport();
    await vi.waitFor(() => expect(root.querySelector('.profile-header')).not.toBeNull());
    await vi.waitFor(() => expect(root.querySelector('ul[aria-labelledby="pending-title"] li')).not.toBeNull());
    const status = root.querySelector('.op-status');
    expect(status?.textContent).toContain('the index has not confirmed it yet');
    expect(status?.textContent).not.toContain('waiting for the index');
    // owner cleanup also owns this hand-rendered root.
  });

  it('owner profiles have no follow control and anonymous viewers get a sign-in action', async ({ signal }) => {
    const { root, signInAs } = await mountPublishingProfile(signal);
    const action = root.querySelector('.profile-header [data-state="signin-required"]');
    expect(action?.textContent).toContain('Sign in to follow this account.');
    expect(action?.querySelector('a')?.getAttribute('href')).toBe('/signin');
    expect(root.querySelector('.follow-control')).toBeNull();

    signInAs(VISITOR);
    await vi.waitFor(() => expect(root.querySelector('.follow-control')).not.toBeNull());
    expect(root.querySelector('.profile-header [data-state="signin-required"]')).toBeNull();

    signInAs(SESSION);
    // The owner's outbox is ready, which is all a follow control waits for.
    await vi.waitFor(() => expect(root.querySelector('button.delete')).not.toBeNull());
    expect(root.querySelector('.follow-control')).toBeNull();
    expect(root.querySelector('.profile-header [data-state="signin-required"]')).toBeNull();
  });

  it('shows delete controls only on the signed-in owner’s records', async ({ signal }) => {
    const { root, signInAs } = await mountPublishingProfile(signal);
    expect(root.querySelector('button.delete')).toBeNull();
    signInAs(VISITOR);
    await vi.waitFor(() => expect(root.querySelector('.follow-control')).not.toBeNull());
    expect(root.querySelector('button.delete')).toBeNull();
    signInAs(SESSION);
    await vi.waitFor(() => expect(root.querySelector('button.delete')).not.toBeNull());
  });
});
