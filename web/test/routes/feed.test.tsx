import type { Scrobble } from '@atmusic/core/api-types';
import { describe, expect, it, vi } from 'vitest';
import { OutboxService } from '../../src/components/outbox-service';
import { example, META, mountOwned, ownTest, SESSION, settleRouteImport } from './support';

describe('web/test/routes/feed.test.tsx', () => {
  it('shows the signed-in owner’s private now-playing card above the feed', async ({ signal }) => {
    const owner = ownTest(signal);
    const now = Date.now();
    const nowPlaying = {
      artist: 'Radiohead',
      track: 'Reckoner',
      album: 'In Rainbows',
      startedAt: new Date(now - 60_000).toISOString(),
      updatedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 300_000).toISOString(),
      durationSeconds: 300,
      source: 'listenbrainz',
      shared: false,
    };
    const app = mountOwned(owner, '/feed', async (input) => {
      const url = new URL(String(input), 'https://music.test');
      if (url.pathname.endsWith('/now-playing'))
        return Response.json({ nowPlaying, serverTime: new Date().toISOString() });
      return undefined;
    });
    app.state.session.value = SESSION;
    await settleRouteImport();
    await vi.waitFor(() => expect(app.root.textContent).toContain('Reckoner'));
    expect(app.root.textContent).toContain('Only you can see this');
    expect(app.root.textContent).toContain('Feed');
    app.cleanup();
  });

  it('loads the public feed through the same-origin read client without a browser PDS session', async ({ signal }) => {
    const owner = ownTest(signal);
    const app = mountOwned(owner, '/feed');
    await settleRouteImport();
    await vi.waitFor(() => expect(app.root.querySelector('ol.scrobble-list')).not.toBeNull());
    expect(app.requests).toContain('/api/v1/feed?scope=global');
    expect(app.root.textContent).toContain('Jóga');
    app.cleanup();
  });

  it('renders items and loads the next page via the opaque nextCursor', async ({ signal }) => {
    const owner = ownTest(signal);
    const requests: string[] = [];
    const first = example<{
      items: Array<Record<string, unknown>>;
      nextCursor: string | null;
      asOf: string;
      indexing: unknown;
    }>('scrobble-page');
    const second = {
      ...first.items[0]!,
      uri: 'at://did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/com.example.atmusic.scrobble/r02',
      track: 'Second Track',
    };
    const app = mountOwned(owner, '/feed', async (input) => {
      const url = new URL(String(input), 'https://music.test');
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname === '/api/v1/meta') return Response.json(META);
      if (url.pathname === '/api/v1/feed' && url.searchParams.has('cursor'))
        return Response.json({ ...first, items: [second], nextCursor: null });
      if (url.pathname === '/api/v1/feed') return Response.json({ ...first, nextCursor: 'opaque-cursor' });
      return undefined;
    });
    await settleRouteImport();
    await vi.waitFor(() => expect(app.root.querySelector('button.load-more')).not.toBeNull());
    app.root.querySelector<HTMLButtonElement>('button.load-more')!.click();
    await vi.waitFor(() => expect(app.root.textContent).toContain('Second Track'));
    expect(requests.some((request) => request.includes('cursor=opaque-cursor'))).toBe(true);
    app.cleanup();
  });

  it('an anonymous user selecting following sees a sign-in prompt and sends no following request', async ({
    signal,
  }) => {
    const owner = ownTest(signal);
    const app = mountOwned(owner, '/feed?scope=following');
    await settleRouteImport();
    await vi.waitFor(() =>
      expect(app.root.textContent).toContain('Sign in to see scrobbles from the accounts you follow'),
    );
    expect(app.requests.some((request) => request.includes('scope=following'))).toBe(false);
    app.cleanup();
  });

  it('page two 503 keeps page one and retry appends page two once', async ({ signal }) => {
    const owner = ownTest(signal);
    const cursors: Array<string | null> = [];
    const first = example<{
      items: Array<Record<string, unknown>>;
      nextCursor: string | null;
      asOf: string;
      indexing: unknown;
    }>('scrobble-page');
    const second = {
      ...first.items[0]!,
      uri: 'at://did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/com.example.atmusic.scrobble/r02',
      track: 'Recovered Track',
    };
    const app = mountOwned(owner, '/feed', async (input) => {
      const url = new URL(String(input), 'https://music.test');
      if (url.pathname !== '/api/v1/feed') return undefined;
      const cursor = url.searchParams.get('cursor');
      cursors.push(cursor);
      if (cursor === null) return Response.json({ ...first, nextCursor: 'retry-cursor' });
      if (cursors.length === 2)
        return Response.json(
          {
            error: {
              code: 'not_ready',
              message: 'temporarily unavailable',
              requestId: '00000000-0000-4000-8000-000000000001',
            },
          },
          { status: 503 },
        );
      return Response.json({ ...first, items: [second], nextCursor: null });
    });
    await settleRouteImport();
    const shown = () =>
      [...app.root.querySelectorAll('#feed-panel li[data-uri]')].map((li) => li.getAttribute('data-uri'));
    const pageOne = first.items.map((item) => item.uri);
    expect(pageOne).not.toEqual([]);
    await vi.waitFor(() => expect(app.root.querySelector('button.load-more')).not.toBeNull());
    app.root.querySelector<HTMLButtonElement>('button.load-more')!.click();
    await vi.waitFor(() => expect(app.root.textContent).toContain('More scrobbles could not be loaded'));
    expect(shown()).toEqual(pageOne);
    const retry = [...app.root.querySelectorAll('button')].find((button) => button.textContent?.includes('Try again'));
    retry?.click();
    await vi.waitFor(() => expect(app.root.textContent).toContain('Recovered Track'));
    expect(shown()).toEqual([...pageOne, second.uri]);
    expect(cursors).toEqual([null, 'retry-cursor', 'retry-cursor']);
    expect(app.root.textContent).not.toContain('More scrobbles could not be loaded');
    app.cleanup();
  });

  it('keeps a queued delete hidden across feed scopes while operation refresh is pending', async ({ signal }) => {
    const owner = ownTest(signal);
    const page = example<{ items: Scrobble[] }>('scrobble-page');
    const deleted = page.items[0]!;
    const storageKey = `atmusic:server-operations:${SESSION.did}`;
    sessionStorage.setItem(
      storageKey,
      JSON.stringify([
        {
          id: 'pending-delete',
          did: SESSION.did,
          uri: deleted.uri,
          kind: 'scrobble_delete',
          state: 'queued',
          seq: 1,
        },
      ]),
    );
    const pendingRefresh = Promise.withResolvers<void>();
    const refresh = vi
      .spyOn(OutboxService.prototype, 'refresh')
      .mockResolvedValueOnce()
      .mockReturnValue(pendingRefresh.promise);
    owner.onCleanup(() => {
      refresh.mockRestore();
      pendingRefresh.resolve();
      sessionStorage.removeItem(storageKey);
    });
    const app = mountOwned(owner, '/feed?scope=following', async (input) => {
      const url = new URL(String(input), 'https://music.test');
      if (url.pathname === '/api/v1/meta')
        return Response.json({ ...META, capabilities: [...META.capabilities, 'publication'] });
      if (url.pathname !== '/api/v1/feed') return undefined;
      const other = { ...deleted, uri: `${deleted.uri}2`, track: `${url.searchParams.get('scope')} track` };
      return Response.json({ ...page, items: [deleted, other], nextCursor: null });
    });
    app.state.session.value = { ...SESSION };
    await settleRouteImport();
    const rowTitles = () => [...app.root.querySelectorAll('li[data-uri] .track')].map((el) => el.textContent);
    await vi.waitFor(() => expect(rowTitles()).toHaveLength(1));
    expect(rowTitles()[0]).toContain('following track');
    app.root.querySelector<HTMLButtonElement>('#feed-tab-global')!.click();
    await vi.waitFor(() => expect(rowTitles().some((title) => title?.includes('global track'))).toBe(true));
    expect(app.root.querySelector(`li[data-uri="${deleted.uri}"]`)).toBeNull();
    app.cleanup();
  });

  it('an empty feed shows an explicit empty state after loading completes', async ({ signal }) => {
    const owner = ownTest(signal);
    const page = example<{ items: unknown[]; nextCursor: string | null; asOf: string; indexing: unknown }>(
      'scrobble-page',
    );
    const app = mountOwned(owner, '/feed', async (input) =>
      new URL(String(input), 'https://music.test').pathname === '/api/v1/feed'
        ? Response.json({ ...page, items: [], nextCursor: null })
        : undefined,
    );
    await settleRouteImport();
    await vi.waitFor(() => expect(app.root.textContent).toContain('No scrobbles yet'));
    expect(app.root.querySelector('[data-state="loading"]')).toBeNull();
    const addScrobble = () => app.root.querySelector('#feed-panel a[href="/scrobble"]');
    expect(addScrobble()).toBeNull();
    app.state.meta.value = { ...META, capabilities: [...META.capabilities, 'publication'] };
    app.state.session.value = SESSION;
    await vi.waitFor(() => expect(addScrobble()?.textContent).toBe('Add scrobble'));
    app.state.meta.value = { ...META, lexiconPrefix: null };
    await vi.waitFor(() => expect(addScrobble()).toBeNull());
    app.cleanup();
  });

  it('shows loading, error, retry and stale-index states without leaving a spinner behind', async ({ signal }) => {
    const owner = ownTest(signal);
    let finishFirst!: (response: Response) => void;
    let feedRequests = 0;
    const page = example<{
      items: Array<Record<string, unknown>>;
      nextCursor: string | null;
      asOf: string;
      indexing: unknown;
    }>('scrobble-page');
    owner.onCleanup(() =>
      finishFirst?.(
        Response.json({ error: { code: 'cancelled', message: 'test ended', requestId: 'test' } }, { status: 503 }),
      ),
    );
    const app = mountOwned(owner, '/feed', async (input) => {
      const url = new URL(String(input), 'https://music.test');
      if (url.pathname !== '/api/v1/feed') return undefined;
      feedRequests++;
      if (feedRequests === 1) return new Promise<Response>((resolve) => (finishFirst = resolve));
      if (feedRequests === 2)
        return Response.json(
          { error: { code: 'not_ready', message: 'temporarily unavailable', requestId: 'test' } },
          { status: 503 },
        );
      return Response.json({
        ...page,
        indexing: { state: 'stale', caughtUp: false, lastIndexedAt: null, lagSeconds: 6 },
      });
    });
    await settleRouteImport();
    await vi.waitFor(() => expect(app.root.querySelector('[data-state="loading"]')).not.toBeNull());
    await vi.waitFor(() => expect(finishFirst).toBeTypeOf('function'));
    finishFirst(
      Response.json(
        { error: { code: 'not_ready', message: 'temporarily unavailable', requestId: 'test' } },
        { status: 503 },
      ),
    );
    await vi.waitFor(() => expect(app.root.querySelector('[data-state="error"]')).not.toBeNull());
    expect(app.root.querySelector('[data-state="loading"]')).toBeNull();
    app.cleanup();

    const staleApp = mountOwned(owner, '/feed', async (input) => {
      if (new URL(String(input), 'https://music.test').pathname !== '/api/v1/feed') return undefined;
      return Response.json({
        ...page,
        indexing: { state: 'stale', caughtUp: false, lastIndexedAt: null, lagSeconds: 6 },
      });
    });
    await settleRouteImport();
    await vi.waitFor(() => expect(staleApp.root.querySelector('[data-state="stale"]')).not.toBeNull());
    expect(staleApp.root.textContent).toContain('The index is behind');
    staleApp.cleanup();
  });

  it('feed actors show their verified handle and fall back to "Unknown account", never the DID', async ({ signal }) => {
    const owner = ownTest(signal);
    const pageOf = (handle: string | null) => {
      const page = example<{ items: Record<string, unknown>[] }>('scrobble-page');
      page.items = page.items.map((item) => ({ ...item, handle }));
      return page;
    };
    for (const [handle, label] of [
      ['alice.test', '@alice.test'],
      [null, 'Unknown account'],
    ] as const) {
      const app = mountOwned(owner, '/feed', async (input) =>
        new URL(String(input), 'https://music.test').pathname === '/api/v1/feed'
          ? Response.json(pageOf(handle))
          : undefined,
      );
      await settleRouteImport();
      await vi.waitFor(() => expect(app.root.querySelector('a.actor')).not.toBeNull());
      const actor = app.root.querySelector('a.actor')!;
      expect(actor.textContent?.trim()).toBe(label);
      expect(actor.getAttribute('href')).toMatch(/^\/u\/did:/);
      expect(app.root.textContent).not.toContain('did:');
      app.cleanup();
    }
  });
});
