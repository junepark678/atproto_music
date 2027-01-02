import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { listImports } from '../../src/api/account';
import { createDefaultServices } from '../../src/components/services';
import { bootstrapSession } from '../../src/session/bootstrap';
import { type Session, SessionClient, sessionClient, sessionFetch } from '../../src/session/client';
import {
  announceSignedOut,
  announceSignIn,
  finishReauthPopup,
  listenForSessionReady,
  REAUTH_POPUP_MARKER,
  SIGN_IN_MARKER,
} from '../../src/session/reauth-channel';
import { createAppState, setScrobbleDraft, setSession } from '../../src/state/store';
import { answerFor } from '../cookie-session';

const sources = import.meta.glob<string>('../../src/**/*.{ts,tsx,js,jsx}', {
  eager: true,
  query: '?raw',
  import: 'default',
});

const dto: Session = {
  did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
  handle: 'alice.test',
  username: 'alice',
  csrfToken: 'csrf-123',
  status: 'active',
  expiresAt: '2026-12-01T00:00:00Z',
};

const bob: Session = {
  ...dto,
  did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb',
  handle: 'bob.test',
  username: 'bob',
  csrfToken: 'bob-csrf',
};
const named = (session: Session, response: Response) => answerFor(session.did, response);

describe('web/test/session/client.test.ts', () => {
  it('only announces and closes the marked reauthentication popup, not a normal bootstrap', () => {
    const announce = vi.fn();
    const close = vi.fn();
    sessionStorage.removeItem(REAUTH_POPUP_MARKER);
    expect(finishReauthPopup(sessionStorage, announce, close)).toBe(false);
    expect(announce).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    sessionStorage.setItem(REAUTH_POPUP_MARKER, '1');
    expect(finishReauthPopup(sessionStorage, announce, close)).toBe(true);
    expect(announce).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem(REAUTH_POPUP_MARKER)).toBeNull();
    expect(finishReauthPopup(sessionStorage, announce, close)).toBe(false);
  });

  it('restores only the same account draft after the app state is recreated', () => {
    sessionStorage.removeItem('atmusic:scrobble-draft');
    const values = {
      artist: 'Draft Artist',
      track: 'Draft Track',
      album: '',
      listenedAt: '2026-01-15T12:00:00Z',
      timeZone: 'UTC',
      durationSeconds: '',
      recordingMbid: '',
    };
    const firstApp = createAppState();
    setSession(firstApp, dto);
    setScrobbleDraft(firstApp, values);
    expect(sessionStorage.getItem('atmusic:scrobble-draft')).toContain('Draft Artist');
    expect(sessionStorage.getItem('atmusic:scrobble-draft')).not.toContain(dto.csrfToken);

    const reloadedApp = createAppState();
    setSession(reloadedApp, dto);
    expect(reloadedApp.scrobbleDraft.value).toEqual({
      did: dto.did,
      revision: 1,
      values,
    });

    const other = { ...dto, did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' as Session['did'] };
    const otherApp = createAppState();
    setSession(otherApp, other);
    expect(otherApp.scrobbleDraft.value).toBeNull();
    expect(sessionStorage.getItem('atmusic:scrobble-draft')).toBeNull();
  });

  it('keeps the reauthentication flag when the initial bootstrap restores an expired session', async () => {
    const reauth = { ...dto, handle: null, status: 'reauth_required' as const };
    const state = createAppState();
    const client = new SessionClient({ fetch: vi.fn().mockResolvedValue(Response.json(reauth)) });

    await expect(
      bootstrapSession(client, (session, reauthRequired, kind) =>
        setSession(state, session, null, { reauthRequired, kind }),
      ),
    ).resolves.toEqual(reauth);

    expect(state.session.value).toEqual(reauth);
    expect(state.reauthRequired.value).toBe(true);
  });

  it('getSession caches csrfToken; every mutation sends X-CSRF-Token with same-origin credentials; 401 shows signed-out and reauth_required shows the re-sign-in banner', async () => {
    const changed = vi.fn();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(dto))
      .mockResolvedValueOnce(named(dto, new Response(null, { status: 204 })))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const client = new SessionClient({ fetch: fetcher, onChange: changed });
    await client.getSession();
    const mutation = await client.mutate('/api/v1/write', { method: 'POST' }, dto.did);
    expect(mutation.status).toBe(204);
    expect(fetcher.mock.calls[0]?.[1]?.credentials).toBe('same-origin');
    expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get('X-CSRF-Token')).toBe(dto.csrfToken);
    expect(fetcher.mock.calls[1]?.[1]?.credentials).toBe('same-origin');
    const unauthorized = await client.mutate('/api/v1/write', { method: 'POST' }, dto.did);
    expect(unauthorized.status).toBe(401);
    expect(client.current()).toBeNull();
    expect(changed).toHaveBeenLastCalledWith(null, true, 'reauth_required');

    const anonymous = new SessionClient({
      fetch: vi.fn().mockResolvedValue(new Response(null, { status: 401 })),
      onChange: changed,
    });
    await expect(anonymous.getSession()).resolves.toBeNull();
    expect(changed).toHaveBeenLastCalledWith(null, false, 'anonymous');
  });

  it('coalesces concurrent session reads and has superseded callers await the replacement read', async () => {
    const reads: PromiseWithResolvers<Response>[] = [];
    const client = new SessionClient({
      fetch: () => {
        reads.push(Promise.withResolvers<Response>());
        return reads.at(-1)!.promise;
      },
    });
    const first = client.getSession();
    const second = client.getSession();
    expect(reads).toHaveLength(1);
    const refresh = client.refresh();
    reads[0]!.resolve(Response.json(dto));
    await Promise.resolve();
    expect(reads).toHaveLength(2);
    reads[1]!.resolve(Response.json(bob));
    await expect(Promise.all([first, second, refresh])).resolves.toEqual([bob, bob, bob]);
  });

  it('a superseded session read fails with its replacement instead of reporting the older account', async () => {
    const older = Promise.withResolvers<Response>();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(dto))
      .mockImplementationOnce(() => older.promise)
      .mockRejectedValueOnce(new TypeError('offline'));
    const client = new SessionClient({ fetch: fetcher });
    await client.getSession();
    const superseded = client.refresh();
    await expect(client.refresh()).rejects.toThrow('offline');
    older.resolve(Response.json(dto));
    await expect(superseded).rejects.toThrow('offline');
  });

  it('accepts reauth_required DTOs but blocks writes except sign-out', async () => {
    const reauth = { ...dto, handle: null, status: 'reauth_required' as const };
    const changed = vi.fn();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(reauth))
      .mockResolvedValueOnce(named(dto, new Response(null, { status: 204 })))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const client = new SessionClient({ fetch: fetcher, onChange: changed });
    await expect(client.getSession()).resolves.toEqual(reauth);
    expect(client.current()).toEqual(reauth);
    expect(changed).toHaveBeenLastCalledWith(reauth, true, 'reauth_required');
    await expect(client.mutate('/api/v1/write', { method: 'POST' }, reauth.did)).rejects.toThrow(
      'Sign in again before making changes.',
    );
    await client.logout();
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(String(fetcher.mock.calls[1]?.[0])).toBe('/api/v1/auth/logout');
    expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get('X-CSRF-Token')).toBe(reauth.csrfToken);
    expect(String(fetcher.mock.calls[2]?.[0])).toBe('/api/v1/auth/session');
  });

  it('clears the reauth flag and draft when sign-out is confirmed during a pending refresh', async () => {
    const reauth = { ...dto, handle: null, status: 'reauth_required' as const };
    let resolveLogout!: (response: Response) => void;
    const pendingLogout = new Promise<Response>((resolve) => (resolveLogout = resolve));
    let resolveRefresh!: (response: Response) => void;
    const pendingRefresh = new Promise<Response>((resolve) => (resolveRefresh = resolve));
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(reauth))
      .mockImplementationOnce(() => pendingLogout)
      .mockImplementationOnce(() => pendingRefresh)
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const state = createAppState();
    const client = new SessionClient({
      fetch: fetcher,
      onChange: (session, reauthRequired, kind) => setSession(state, session, null, { reauthRequired, kind }),
    });
    await client.getSession();
    const values = {
      artist: 'Draft Artist',
      track: 'Draft Track',
      album: '',
      listenedAt: '2026-01-15T12:00:00Z',
      timeZone: 'UTC',
      durationSeconds: '',
      recordingMbid: '',
    };
    setScrobbleDraft(state, values);
    const logout = client.logout();
    const refresh = client.refresh();
    resolveLogout(named(dto, new Response(null, { status: 204 })));
    await logout;
    resolveRefresh(new Response(null, { status: 401 }));
    await expect(refresh).resolves.toBeNull();
    expect(state.session.value).toBeNull();
    expect(state.reauthRequired.value).toBe(false);
    expect(state.scrobbleDraft.value).toBeNull();
  });

  it('clears reauthentication state after logout returns 401', async () => {
    const reauth = { ...dto, handle: null, status: 'reauth_required' as const };
    const state = createAppState();
    const values = {
      artist: 'Draft Artist',
      track: 'Draft Track',
      album: '',
      listenedAt: '2026-01-15T12:00:00Z',
      timeZone: 'UTC',
      durationSeconds: '',
      recordingMbid: '',
    };
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(reauth))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const client = new SessionClient({
      fetch: fetcher,
      onChange: (session, reauthRequired, kind) => setSession(state, session, null, { reauthRequired, kind }),
    });
    await client.getSession();
    setScrobbleDraft(state, values);

    await client.logout();

    expect(state.session.value).toBeNull();
    expect(state.reauthRequired.value).toBe(false);
    expect(state.scrobbleDraft.value).toBeNull();
    expect(sessionStorage.getItem('atmusic:scrobble-draft')).toBeNull();
  });

  it('does not keep the published session when logout reconciliation fails', async () => {
    const state = createAppState();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(dto))
      .mockResolvedValueOnce(named(dto, new Response(null, { status: 204 })))
      .mockRejectedValueOnce(new TypeError('offline'));
    const client = new SessionClient({
      fetch: fetcher,
      onChange: (session, reauthRequired, kind) => setSession(state, session, null, { reauthRequired, kind }),
    });
    await client.getSession();

    await expect(client.logout()).resolves.toBeUndefined();

    expect(client.current()).toBeNull();
    expect(state.session.value).toBeNull();
    expect(state.reauthRequired.value).toBe(false);
  });

  it('refreshes a cached expired session on focus when BroadcastChannel is unavailable', async () => {
    const reauth = { ...dto, handle: null, status: 'reauth_required' as const };
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(reauth)).mockResolvedValueOnce(Response.json(dto));
    const client = new SessionClient({ fetch: fetcher });
    await client.getSession();
    vi.stubGlobal('BroadcastChannel', undefined);
    const stop = listenForSessionReady(client);
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(client.current()).toEqual(dto));
    expect(fetcher).toHaveBeenCalledTimes(2);
    stop();
    window.dispatchEvent(new Event('focus'));
    expect(fetcher).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it('announces an ordinary sign-in to other tabs once', () => {
    const notify = vi.fn();
    sessionStorage.removeItem(SIGN_IN_MARKER);
    announceSignIn(sessionStorage, notify);
    expect(notify).not.toHaveBeenCalled();
    sessionStorage.setItem(SIGN_IN_MARKER, '1');
    announceSignIn(sessionStorage, notify);
    announceSignIn(sessionStorage, notify);
    expect(notify).toHaveBeenCalledOnce();
  });

  it('hears only a changed cookie on a re-read, and ends a session the server no longer knows', async () => {
    const changed = vi.fn();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(dto))
      .mockResolvedValueOnce(Response.json({ ...dto, expiresAt: '2026-12-02T00:00:00Z' }))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(Response.json(bob))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const client = new SessionClient({ fetch: fetcher, onChange: changed });
    await client.getSession();
    await client.refresh();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(client.current()?.expiresAt).toBe('2026-12-02T00:00:00Z');
    await expect(client.refresh()).rejects.toThrow('offline');
    expect(changed).toHaveBeenCalledTimes(1);

    await client.refresh();
    expect(changed).toHaveBeenLastCalledWith(bob, false, 'authenticated');
    await client.refresh();
    expect(changed).toHaveBeenLastCalledWith(null, true, 'reauth_required');
  });

  it.each([
    ['names another account', () => named(bob, Response.json({ items: [] }))],
    ['names no account', () => Response.json({ items: [] })],
  ])('discards a private answer that %s and reads the session again', async (_name, answer) => {
    const client = sessionClient();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(dto))
      .mockImplementationOnce(async () => answer())
      .mockResolvedValueOnce(Response.json(bob));
    vi.stubGlobal('fetch', fetcher);
    await client.refresh();
    await expect(listImports(dto.did)).rejects.toThrow('The signed-in account changed');
    expect(client.current()).toEqual(bob);
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
      '/api/v1/auth/session',
      '/api/v1/imports',
      '/api/v1/auth/session',
    ]);
    client.unauthorized();
  });

  it('sends no private read for an account that is not signed in, and passes on a failure that names nobody', async () => {
    const client = sessionClient();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(bob))
      .mockResolvedValueOnce(new Response(null, { status: 502 }));
    vi.stubGlobal('fetch', fetcher);
    await client.refresh();
    await expect(listImports(dto.did)).rejects.toThrow('The signed-in account changed');
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(listImports(bob.did)).rejects.toThrow('/api/v1/imports (502)');
    expect(client.current()).toEqual(bob);
    client.unauthorized();
    await expect(listImports(bob.did)).rejects.toThrow('The signed-in account changed');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('accepts a public answer for the account a first session read finds, and no other', async () => {
    const answers = [named(dto, Response.json({})), named(bob, Response.json({})), Response.json({})];
    const client = new SessionClient({
      fetch: async (path) => (path === '/api/v1/auth/session' ? Response.json(dto) : answers.shift()!),
    });
    const nowPlaying = () => client.request('/api/v1/users/x/now-playing');
    await expect(nowPlaying()).resolves.toMatchObject({ status: 200 });
    expect(client.current()).toEqual(dto);
    await expect(nowPlaying()).rejects.toThrow('The signed-in account changed');
    await expect(nowPlaying()).resolves.toMatchObject({ status: 200 });
  });

  it('keeps a write’s 401 through a concurrent session re-read until a replacement is confirmed', async () => {
    for (const replacement of [null, bob]) {
      const write = Promise.withResolvers<Response>();
      const overtaken = Promise.withResolvers<Response>();
      const changed = vi.fn();
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(Response.json(dto))
        .mockImplementationOnce(() => write.promise)
        .mockImplementationOnce(() => overtaken.promise)
        .mockResolvedValueOnce(replacement ? Response.json(replacement) : new Response(null, { status: 503 }));
      const client = new SessionClient({ fetch: fetcher, onChange: changed });
      await client.getSession();
      const sent = client.mutate('/api/v1/write', { method: 'POST' }, dto.did);
      const reread = client.refresh().catch(() => null);
      write.resolve(new Response(null, { status: 401 }));
      expect((await sent).status).toBe(401);
      expect(changed).toHaveBeenNthCalledWith(2, null, true, 'reauth_required');
      overtaken.resolve(Response.json(dto));
      await reread;
      expect(client.current()).toEqual(replacement);
    }
  });

  it.each([
    ['sends a write once the check has confirmed its session', () => Response.json(dto), null, [dto.csrfToken]],
    [
      'drops a write when the check finds another session of the account',
      () => Response.json({ ...dto, csrfToken: 'replacement-csrf' }),
      'The signed-in account changed',
      [],
    ],
    ['drops a write when the check finds another account', () => Response.json(bob), 'account changed', []],
    ['drops a write when the session has ended', () => new Response(null, { status: 401 }), 'Sign in to continue', []],
    [
      'drops a write when the check fails',
      () => new Response(null, { status: 503 }),
      'so nothing was sent. Try again.',
      [],
    ],
  ])('%s', async (_name, found, refusal, sent) => {
    const check = Promise.withResolvers<Response>();
    const tokens: (string | null)[] = [];
    let first = true;
    const client = new SessionClient({
      fetch: async (path, init) => {
        if (path === '/api/v1/auth/session') {
          if (!first) return check.promise;
          first = false;
          return Response.json(dto);
        }
        tokens.push(new Headers(init?.headers).get('X-CSRF-Token'));
        return named(dto, new Response(null, { status: 204 }));
      },
    });
    await client.getSession();
    client.returned({ hide: false }).catch(() => undefined);
    const write = client.mutate('/api/v1/account/app-passwords', { method: 'POST' }, dto.did);
    write.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(tokens).toEqual([]);
    check.resolve(found());
    if (refusal === null) expect((await write).status).toBe(204);
    else await expect(write).rejects.toThrow(refusal);
    expect(tokens).toEqual(sent);
  });

  it('sends no write after a check has failed, until one succeeds', async () => {
    const answers = [Response.json(dto), new Response(null, { status: 503 }), Response.json(dto)];
    const sent: string[] = [];
    const client = new SessionClient({
      fetch: async (path) => {
        sent.push(String(path));
        return path === '/api/v1/auth/session' ? answers.shift()! : named(dto, new Response(null, { status: 204 }));
      },
    });
    await client.getSession();
    await expect(client.returned({ hide: false })).rejects.toThrow('503');
    expect(client.lock.value).toBe('failed');
    await expect(client.mutate('/api/v1/write', { method: 'POST' }, dto.did)).rejects.toThrow('nothing was sent');
    expect(sent).not.toContain('/api/v1/write');
    await client.returned({ hide: true });
    expect(client.lock.value).toBe('open');
    await client.mutate('/api/v1/write', { method: 'POST' }, dto.did);
    expect(sent.at(-1)).toBe('/api/v1/write');
  });

  /** A client signed in as dto beside a server whose session and import answers are all held. */
  async function heldServer() {
    const checks: PromiseWithResolvers<Response>[] = [];
    const reads: PromiseWithResolvers<Response>[] = [];
    const client = new SessionClient({
      fetch: (path) => {
        const held = Promise.withResolvers<Response>();
        (path === '/api/v1/auth/session' ? checks : reads).push(held);
        return held.promise;
      },
    });
    const first = client.getSession();
    checks[0]!.resolve(Response.json(dto));
    await first;
    return {
      client,
      checks,
      reads,
      poll: () =>
        client.request('/api/v1/imports', {}, dto.did).then(
          () => 'accepted',
          (error: Error) => error.name,
        ),
      settle: () => new Promise((resolve) => setTimeout(resolve, 5)),
    };
  }

  it('reads the session once for many answers that name another account', async () => {
    const h = await heldServer();
    const polls = Array.from({ length: 12 }, h.poll);
    h.reads[0]!.resolve(named(bob, Response.json({})));
    await h.settle();
    expect(h.client.lock.value).toBe('checking');
    // A poll sent while that read is out is refused for the same reason.
    polls.push(h.poll());
    for (const read of h.reads.slice(1, 7).concat(h.reads[12]!)) read.resolve(named(bob, Response.json({})));
    await h.settle();
    expect(h.checks).toHaveLength(2);
    h.checks[1]!.resolve(Response.json(dto));
    await h.settle();
    for (const read of h.reads) read.resolve(named(bob, Response.json({})));
    expect(new Set(await Promise.all(polls))).toEqual(new Set(['SessionIdentityChangedError']));
    expect(h.checks).toHaveLength(2);
    expect(h.client.lock.value).toBe('open');

    const later = h.poll();
    h.reads.at(-1)!.resolve(named(bob, Response.json({})));
    await h.settle();
    expect(h.checks).toHaveLength(3);
    expect(h.client.lock.value).toBe('checking');
    h.checks[2]!.resolve(Response.json(bob));
    await later;
  });

  it('a write, a read and both refreshes follow the newest check, whatever a superseded one answers', async () => {
    for (const outcome of ['confirmed', 'failed', 'replaced'] as const) {
      const h = await heldServer();
      const settled: string[] = [];
      const follow = (name: string, wait: Promise<unknown>) =>
        wait.then(
          () => settled.push(`${name} released`),
          (error: Error) => settled.push(`${name}: ${error.message}`),
        );
      follow('first', h.client.refresh());
      follow('write', h.client.mutate('/api/v1/write', { method: 'POST' }, dto.did));
      follow('second', h.client.refresh());
      // Whether the superseded request fails, succeeds or never answers does not matter.
      if (outcome === 'confirmed') h.checks[1]!.resolve(new Response(null, { status: 503 }));
      else if (outcome === 'failed') h.checks[1]!.resolve(Response.json(dto));
      await h.settle();
      expect(settled, outcome).toEqual([]);
      expect(h.reads, outcome).toHaveLength(0);
      h.checks[2]!.resolve(
        outcome === 'failed' ? new Response(null, { status: 503 }) : Response.json(outcome === 'replaced' ? bob : dto),
      );
      await h.settle();
      expect(h.reads, outcome).toHaveLength(outcome === 'confirmed' ? 1 : 0);
      h.reads[0]?.resolve(named(dto, new Response(null, { status: 204 })));
      await h.settle();
      expect(settled.sort(), outcome).toEqual(
        outcome === 'failed'
          ? [
              'first: Session request failed (503)',
              'second: Session request failed (503)',
              'write: Your sign-in could not be checked, so nothing was sent. Try again.',
            ]
          : [
              'first released',
              'second released',
              outcome === 'confirmed'
                ? 'write released'
                : 'write: The signed-in account changed. Reload before continuing.',
            ],
      );
    }
  });

  it('never releases a write later through a request that a failed check and its retry have overtaken', async () => {
    const h = await heldServer();
    h.client.refresh().catch(() => undefined);
    const write = h.client.mutate('/api/v1/write', { method: 'POST' }, dto.did);
    write.catch(() => undefined);
    const newer = h.client.refresh();
    h.checks[2]!.resolve(new Response(null, { status: 503 }));
    await expect(newer).rejects.toThrow('503');
    await expect(write).rejects.toThrow('nothing was sent');
    const retry = h.client.returned({ hide: true });
    h.checks[3]!.resolve(Response.json(dto));
    await retry;
    h.checks[1]!.resolve(Response.json(dto));
    await h.settle();
    expect(h.reads).toHaveLength(0);
    expect(h.client.lock.value).toBe('open');
  });

  it('a first read, and a public answer that waits for it, follow the newest check too', async () => {
    const checks: PromiseWithResolvers<Response>[] = [];
    const client = new SessionClient({
      fetch: async (path) => {
        if (path !== '/api/v1/auth/session') return named(bob, Response.json({}));
        checks.push(Promise.withResolvers<Response>());
        return checks.at(-1)!.promise;
      },
    });
    const first = client.getSession();
    const answer = client.request('/api/v1/users/x/now-playing');
    await new Promise((resolve) => setTimeout(resolve, 5));
    client.refresh().catch(() => undefined);
    checks[0]!.resolve(Response.json(dto));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(client.current()).toBeNull();
    checks[1]!.resolve(Response.json(bob));
    await expect(first).resolves.toEqual(bob);
    await expect(answer).resolves.toMatchObject({ status: 200 });
  });

  it('getSession gives the answer of an open check before the published session, and a sign-out obeys it', async () => {
    const h = await heldServer();
    await expect(h.client.getSession()).resolves.toEqual(dto);
    expect(h.checks).toHaveLength(1);

    h.client.refresh().catch(() => undefined);
    const asked = h.client.getSession();
    const signOut = h.client.logout();
    signOut.catch(() => undefined);
    expect(h.client.current()).toEqual(dto);
    expect(h.checks).toHaveLength(2);
    h.checks[1]!.resolve(Response.json(bob));
    await expect(asked).resolves.toEqual(bob);
    await expect(signOut).rejects.toThrow('The signed-in account changed');
    expect(h.reads).toHaveLength(0);
    expect(h.client.current()).toEqual(bob);

    const failing = h.client.refresh();
    const asker = h.client.getSession();
    const refused = h.client.logout();
    for (const waiter of [failing, asker, refused]) waiter.catch(() => undefined);
    h.checks[2]!.resolve(new Response(null, { status: 503 }));
    for (const waiter of [failing, asker]) await expect(waiter).rejects.toThrow('503');
    await expect(refused).rejects.toThrow('nothing was sent');
    expect(h.reads).toHaveLength(0);
    await expect(h.client.getSession()).resolves.toEqual(bob);
  });

  it.each([
    ['a visible', false],
    ['a hidden', true],
  ])('one sign-out announcement during a check starts one new read in %s tab', async (_name, hidden) => {
    const h = await heldServer();
    onTestFinished(listenForSessionReady(h.client));
    onTestFinished(() => void delete (document as { hidden?: boolean }).hidden);
    const check = h.client.refresh();
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    announceSignedOut(dto);
    await vi.waitFor(() => expect(h.client.current()).toBeNull());
    await h.settle();
    expect(h.checks).toHaveLength(3);
    h.checks[1]!.resolve(Response.json(dto));
    await h.settle();
    expect(h.client.current()).toBeNull();
    h.checks.at(-1)!.resolve(Response.json(bob));
    await expect(check).resolves.toEqual(bob);
  });

  it('keeps waiting when another tab’s sign-out overtakes the check, and takes the answer of a new one', async () => {
    const h = await heldServer();
    const check = h.client.refresh();
    h.client.signedOutElsewhere(dto.csrfToken);
    h.checks[1]!.resolve(Response.json(dto));
    await h.settle();
    expect(h.client.current()).toBeNull();
    h.checks[2]!.resolve(Response.json(bob));
    await expect(check).resolves.toEqual(bob);
  });

  it('lets a newer announcement overtake the read an answer for another account started', async () => {
    const h = await heldServer();
    const poll = h.poll();
    h.reads[0]!.resolve(named(bob, Response.json({})));
    await h.settle();
    const announced = h.client.refresh({ hide: true });
    expect(h.checks).toHaveLength(3);
    h.checks[1]!.resolve(Response.json(dto));
    await h.settle();
    expect(h.client.lock.value).toBe('checking');
    h.checks[2]!.resolve(Response.json(bob));
    await expect(announced).resolves.toEqual(bob);
    await poll;
    expect(h.client.lock.value).toBe('open');
  });

  it('checks once per return, and never joins a check from before the user left', async () => {
    const h = await heldServer();
    const before = h.client.epoch.value;
    const returns = () => h.client.epoch.value - before;
    const stop = listenForSessionReady(h.client);
    const answer = async (session: Session) => {
      h.checks.at(-1)!.resolve(Response.json(session));
      await h.settle();
    };
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    expect(h.checks).toHaveLength(2);
    expect(h.client.lock.value).toBe('checking');
    // At once, so that no answer asked for before the return still counts.
    expect(returns()).toBe(1);
    await answer(dto);
    expect(returns()).toBe(1);

    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
    expect(h.checks).toHaveLength(3);
    expect(h.client.lock.value).toBe('open');
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
    expect(h.checks).toHaveLength(4);
    h.checks[2]!.resolve(Response.json(dto));
    await h.settle();
    expect(returns()).toBe(3);
    await answer(bob);
    expect(h.client.current()).toEqual(bob);
    // The check replaced the session too.
    expect(returns()).toBe(4);

    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
    expect(h.checks).toHaveLength(6);
    await answer(bob);
    stop();
  });

  it('announces a confirmed sign-out before reading the cookie again, and no failed one', async () => {
    const h = await heldServer();
    const ended = vi.fn();
    const refused = h.client.logout(ended);
    h.reads[0]!.resolve(named(dto, new Response(null, { status: 503 })));
    await expect(refused).rejects.toThrow('Sign out failed (503)');
    expect(ended).not.toHaveBeenCalled();
    expect(h.client.current()).toEqual(dto);

    const signedOut = h.client.logout(ended);
    h.reads[1]!.resolve(named(dto, new Response(null, { status: 204 })));
    await h.settle();
    expect(h.checks).toHaveLength(2);
    expect(ended).toHaveBeenCalledExactlyOnceWith(dto);
    h.checks[1]!.resolve(new Response(null, { status: 401 }));
    await signedOut;
  });

  it.each([
    ['a sign-out', false],
    ['a sign-out whose refused poll looked like an expiry first', true],
  ])('%s in another tab drops the draft here, even in a hidden tab', async (_name, expiredFirst) => {
    const state = createAppState();
    const h = await heldServer();
    h.client.subscribe((session, reauthRequired, kind) => setSession(state, session, null, { reauthRequired, kind }));
    setSession(state, dto);
    setScrobbleDraft(state, {
      artist: 'Draft Artist',
      track: 'Draft Track',
      album: '',
      listenedAt: '2026-01-15T12:00:00Z',
      durationSeconds: '',
      recordingMbid: '',
      timeZone: 'UTC',
    });
    const stop = listenForSessionReady(h.client);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    if (expiredFirst) {
      h.client.unauthorized();
      expect(state.scrobbleDraft.value).not.toBeNull();
      expect(state.reauthRequired.value).toBe(true);
    }
    announceSignedOut({ ...dto, csrfToken: 'some-older-session' });
    await h.settle();
    expect(state.scrobbleDraft.value).not.toBeNull();
    announceSignedOut(dto);
    await vi.waitFor(() => expect(state.scrobbleDraft.value).toBeNull());
    expect(state.session.value).toBeNull();
    expect(state.reauthRequired.value).toBe(false);
    expect(sessionStorage.getItem('atmusic:scrobble-draft')).toBeNull();
    expect(h.checks).toHaveLength(1);
    delete (document as { hidden?: boolean }).hidden;
    stop();
  });

  it('a sign-out tells the other tabs to read the session again', async () => {
    const other = new SessionClient({
      fetch: vi
        .fn()
        .mockResolvedValueOnce(Response.json(dto))
        .mockResolvedValue(new Response(null, { status: 401 })),
    });
    await other.getSession();
    const stop = listenForSessionReady(other);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(dto))
        .mockResolvedValueOnce(named(dto, new Response(null, { status: 204 })))
        .mockResolvedValue(new Response(null, { status: 401 })),
    );
    await sessionClient().refresh();
    await (await createDefaultServices().session()).signOut();
    await vi.waitFor(() => expect(other.current()).toBeNull());
    stop();
  });

  it('keeps the reauthentication notice through an anonymous refresh and clears it after the cookie session returns', async () => {
    const changed = vi.fn();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json(dto));
    const client = new SessionClient({ fetch: fetcher, onChange: changed });
    client.unauthorized();
    await expect(client.getSession()).resolves.toBeNull();
    expect(changed).toHaveBeenLastCalledWith(null, true, 'reauth_required');

    await expect(client.refresh()).resolves.toEqual(dto);
    expect(changed).toHaveBeenLastCalledWith(dto, false, 'authenticated');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('ignores a stale refresh response when a newer refresh has restored the active session', async () => {
    let resolveInitial!: (response: Response) => void;
    let resolveOlder!: (response: Response) => void;
    let resolveNewer!: (response: Response) => void;
    const fetcher = vi
      .fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveInitial = resolve)))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveOlder = resolve)))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveNewer = resolve)));
    const changed: Array<Session | null> = [];
    const client = new SessionClient({ fetch: fetcher, onChange: (session) => changed.push(session) });
    const initial = client.getSession();
    resolveInitial(Response.json(dto));
    await initial;

    const older = client.refresh();
    const newer = client.refresh();
    resolveNewer(Response.json({ ...dto, did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' }));
    await expect(newer).resolves.toMatchObject({ did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' });
    resolveOlder(new Response(null, { status: 401 }));
    await expect(older).resolves.toMatchObject({ did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' });

    expect(client.current()?.did).toBe('did:plc:bbbbbbbbbbbbbbbbbbbbbbbb');
    expect(changed.at(-1)?.did).toBe('did:plc:bbbbbbbbbbbbbbbbbbbbbbbb');
  });

  it('ignores a stale session body that finishes parsing after a newer refresh', async () => {
    let resolveInitial!: (response: Response) => void;
    let resolveOlder!: (response: Response) => void;
    let resolveNewer!: (response: Response) => void;
    let resolveOlderJson!: (value: Session) => void;
    const olderJson = new Promise<Session>((resolve) => (resolveOlderJson = resolve));
    const fetcher = vi
      .fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveInitial = resolve)))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveOlder = resolve)))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveNewer = resolve)));
    const client = new SessionClient({ fetch: fetcher });
    const initial = client.getSession();
    resolveInitial(Response.json(dto));
    await initial;

    const older = client.refresh();
    let jsonStarted!: () => void;
    const started = new Promise<void>((resolve) => (jsonStarted = resolve));
    resolveOlder({
      status: 200,
      ok: true,
      json: () => {
        jsonStarted();
        return olderJson;
      },
    } as Response);
    await started;
    const newer = client.refresh();
    resolveNewer(Response.json({ ...dto, did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' }));
    await newer;
    resolveOlderJson(dto);
    await older;

    expect(client.current()?.did).toBe('did:plc:bbbbbbbbbbbbbbbbbbbbbbbb');
  });

  it('refuses to send a stale account write with a newly resolved account CSRF token', async () => {
    const other = { ...dto, did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' as Session['did'], csrfToken: 'bob-csrf' };
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(other));
    const client = new SessionClient({ fetch: fetcher });
    await client.getSession();

    await expect(client.mutate('/api/v1/scrobbles', { method: 'POST', body: '{}' }, dto.did)).rejects.toThrow(
      'The signed-in account changed. Reload before continuing.',
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]?.[0])).toBe('/api/v1/auth/session');
  });

  it('does not let a mutation 401 from the previous account clear a newer session', async () => {
    let resolveWrite!: (response: Response) => void;
    const pendingWrite = new Promise<Response>((resolve) => (resolveWrite = resolve));
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(dto))
      .mockImplementationOnce(() => pendingWrite)
      .mockResolvedValueOnce(Response.json(bob));
    const client = new SessionClient({ fetch: fetcher });
    await client.getSession();
    const write = client.mutate('/api/v1/write', { method: 'POST' }, dto.did);
    await expect(client.refresh()).resolves.toEqual(bob);
    resolveWrite(new Response(null, { status: 401 }));
    expect((await write).status).toBe(401);
    expect(client.current()).toEqual(bob);
  });

  it('preserves a newer account draft while reconciling logout against a pending refresh', async () => {
    let resolveLogout!: (response: Response) => void;
    const pendingLogout = new Promise<Response>((resolve) => (resolveLogout = resolve));
    let resolveRefresh!: (response: Response) => void;
    const pendingRefresh = new Promise<Response>((resolve) => (resolveRefresh = resolve));
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(dto))
      .mockImplementationOnce(() => pendingLogout)
      .mockResolvedValueOnce(Response.json(bob))
      .mockImplementationOnce(() => pendingRefresh)
      .mockResolvedValueOnce(Response.json(bob));
    const state = createAppState();
    const values = {
      artist: 'Bob Draft',
      track: 'Draft Track',
      album: '',
      listenedAt: '2026-01-15T12:00:00Z',
      timeZone: 'UTC',
      durationSeconds: '',
      recordingMbid: '',
    };
    const client = new SessionClient({
      fetch: fetcher,
      onChange: (session, reauthRequired, kind) => setSession(state, session, null, { reauthRequired, kind }),
    });
    await client.getSession();
    const logout = client.logout();
    await expect(client.refresh()).resolves.toEqual(bob);
    setScrobbleDraft(state, values);
    const refresh = client.refresh();
    resolveLogout(named(dto, new Response(null, { status: 204 })));
    await logout;
    resolveRefresh(Response.json(dto));
    await expect(refresh).resolves.toEqual(bob);
    expect(client.current()).toEqual(bob);
    expect(state.session.value).toEqual(bob);
    expect(state.scrobbleDraft.value).toEqual({ did: bob.did, revision: 1, values });
  });

  it('does not let a late 401 logout for one account clear a newer account', async () => {
    let resolveLogout!: (response: Response) => void;
    const pendingLogout = new Promise<Response>((resolve) => (resolveLogout = resolve));
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(dto))
      .mockImplementationOnce(() => pendingLogout)
      .mockResolvedValueOnce(Response.json(bob))
      .mockResolvedValueOnce(Response.json(bob));
    const state = createAppState();
    const client = new SessionClient({
      fetch: fetcher,
      onChange: (session, reauthRequired, kind) => setSession(state, session, null, { reauthRequired, kind }),
    });
    await client.getSession();
    const logout = client.logout();
    await expect(client.refresh()).resolves.toEqual(bob);
    const values = {
      artist: 'Bob Draft',
      track: 'Draft Track',
      album: '',
      listenedAt: '2026-01-15T12:00:00Z',
      timeZone: 'UTC',
      durationSeconds: '',
      recordingMbid: '',
    };
    setScrobbleDraft(state, values);

    resolveLogout(new Response(null, { status: 401 }));
    await logout;

    expect(client.current()).toEqual(bob);
    expect(state.session.value).toEqual(bob);
    expect(state.scrobbleDraft.value?.values).toEqual(values);
  });

  it('does not let a late logout clear a replacement session for the same account', async () => {
    sessionStorage.removeItem('atmusic:scrobble-draft');
    let resolveLogout!: (response: Response) => void;
    const pendingLogout = new Promise<Response>((resolve) => (resolveLogout = resolve));
    const replacement = { ...dto, csrfToken: 'replacement-csrf', expiresAt: '2026-12-02T00:00:00Z' };
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(dto))
      .mockImplementationOnce(() => pendingLogout)
      .mockResolvedValueOnce(Response.json(replacement))
      // logout() re-reads the cookie afterwards; it still holds the replacement session.
      .mockResolvedValueOnce(Response.json(replacement));
    const state = createAppState();
    const values = {
      artist: 'Same Account Draft',
      track: 'Draft Track',
      album: '',
      listenedAt: '2026-01-15T12:00:00Z',
      timeZone: 'UTC',
      durationSeconds: '',
      recordingMbid: '',
    };
    const changes: Array<{ session: Session | null; kind: string }> = [];
    const client = new SessionClient({
      fetch: fetcher,
      onChange: (session, reauthRequired, kind) => {
        changes.push({ session, kind });
        setSession(state, session, null, { reauthRequired, kind });
      },
    });
    await client.getSession();
    const logout = client.logout();
    await expect(client.refresh()).resolves.toEqual(replacement);
    setScrobbleDraft(state, values);

    resolveLogout(new Response(null, { status: 401 }));
    await logout;

    expect(client.current()).toEqual(replacement);
    expect(state.session.value).toEqual(replacement);
    expect(state.scrobbleDraft.value?.values).toEqual(values);
    expect(changes.map((change) => change.kind)).not.toContain('signed_out');
    sessionStorage.removeItem('atmusic:scrobble-draft');
  });

  it('re-reads the cookie after logout instead of retaining a cached replacement account', async () => {
    let resolveLogout!: (response: Response) => void;
    const pendingLogout = new Promise<Response>((resolve) => (resolveLogout = resolve));
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(dto))
      .mockImplementationOnce(() => pendingLogout)
      .mockResolvedValueOnce(Response.json(bob))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const state = createAppState();
    const client = new SessionClient({
      fetch: fetcher,
      onChange: (session, reauthRequired, kind) => setSession(state, session, null, { reauthRequired, kind }),
    });
    await client.getSession();
    const logout = client.logout();
    await expect(client.refresh()).resolves.toEqual(bob);

    resolveLogout(named(dto, new Response(null, { status: 204 })));
    await logout;

    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(String(fetcher.mock.calls[3]?.[0])).toBe('/api/v1/auth/session');
    expect(client.current()).toBeNull();
    expect(state.session.value).toBeNull();
    expect(state.reauthRequired.value).toBe(false);
  });

  it('does not let an authenticated GET 401 from the previous account clear a newer session', async () => {
    const client = sessionClient();
    let resolveOldGet!: (response: Response) => void;
    const pendingGet = new Promise<Response>((resolve) => (resolveOldGet = resolve));
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(dto))
      .mockImplementationOnce(() => pendingGet)
      .mockResolvedValueOnce(Response.json(bob));
    vi.stubGlobal('fetch', fetcher);
    await client.refresh();
    const oldGet = sessionFetch('/api/v1/account/credentials');
    await expect(client.refresh()).resolves.toEqual(bob);
    resolveOldGet(new Response(null, { status: 401 }));
    expect((await oldGet).status).toBe(401);
    expect(client.current()).toEqual(bob);
  });

  it('preserves a scrobble draft only through same-account reauthentication', () => {
    const state = createAppState();
    setSession(state, dto);
    const values = {
      artist: 'Draft Artist',
      track: 'Draft Track',
      album: '',
      listenedAt: '2026-01-15T12:00:00Z',
      timeZone: 'UTC',
      durationSeconds: '',
      recordingMbid: '',
    };
    setScrobbleDraft(state, values);
    setSession(state, null, null, { reauthRequired: true });
    expect(state.scrobbleDraft.value).toEqual({ did: dto.did, revision: 1, values });

    const other = { ...dto, did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' as Session['did'] };
    setSession(state, other);
    expect(state.scrobbleDraft.value).toBeNull();
    setScrobbleDraft(state, values);
    setSession(state, null, null, { kind: 'signed_out' });
    expect(state.scrobbleDraft.value).toBeNull();
  });

  it('keeps a persisted draft through anonymous bootstrap and restores it only for the same account', async () => {
    sessionStorage.removeItem('atmusic:scrobble-draft');
    const original = createAppState();
    setSession(original, dto);
    const values = {
      artist: 'Persisted Artist',
      track: 'Persisted Track',
      album: '',
      listenedAt: '2026-01-15T12:00:00Z',
      timeZone: 'UTC',
      durationSeconds: '',
      recordingMbid: '',
    };
    setScrobbleDraft(original, values);

    const reloaded = createAppState();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json(dto));
    const client = new SessionClient({
      fetch: fetcher,
      onChange: (session, reauthRequired, kind) => setSession(reloaded, session, null, { reauthRequired, kind }),
    });

    await expect(client.getSession()).resolves.toBeNull();
    expect(reloaded.session.value).toBeNull();
    expect(reloaded.scrobbleDraft.value).toBeNull();
    expect(sessionStorage.getItem('atmusic:scrobble-draft')).toContain('Persisted Artist');

    await expect(client.refresh()).resolves.toEqual(dto);
    expect(reloaded.session.value).toEqual(dto);
    expect(reloaded.scrobbleDraft.value).toEqual({ did: dto.did, revision: 1, values });
  });

  it('the app state store holds the server Session DTO, and no module under web/src imports from web/src/oauth', async () => {
    const state = createAppState();
    setSession(state, dto);
    expect(state.session.value).toEqual(dto);
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 401 }));
    await sessionFetch('/api/v1/operations/op-1');
    expect(fetcher.mock.calls[0]?.[1]?.credentials).toBe('same-origin');

    const importPattern = /\b(?:from\s+|import\s*(?:\(\s*)?)['"]([^'"]+)['"]/g;
    const offenders: string[] = [];
    for (const [path, source] of Object.entries(sources)) {
      for (const match of source.matchAll(importPattern)) {
        const specifier = match[1] ?? '';
        if (specifier.split('/').includes('oauth')) offenders.push(`${path}: ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
