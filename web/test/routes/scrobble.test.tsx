import { render } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/app';
import { toLocalInput } from '../../src/components/format';
import { OutboxService } from '../../src/components/outbox-service';
import { type ScreenServices, ServicesProvider } from '../../src/components/services';
import type { OutboxOperation } from '../../src/outbox/overlay';
import { ScrobbleForm } from '../../src/routes/scrobble';
import { type Session, sessionClient } from '../../src/session/client';
import { announceSessionReady, listenForSessionReady } from '../../src/session/reauth-channel';
import { AppStateContext, createAppState, setSession } from '../../src/state/store';
import { META, manualServices, mountOwned, ownTest, settleRouteImport } from './support';

const session: Session = {
  did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
  handle: 'alice.test',
  username: 'alice',
  csrfToken: 'csrf',
  status: 'active',
  expiresAt: '2026-12-01T00:00:00Z',
};
const operation = {
  id: 'op-123',
  kind: 'scrobble.create',
  origin: 'web',
  attempts: 1,
  createdAt: '2026-01-15T12:00:00Z',
  updatedAt: '2026-01-15T12:00:00Z',
};
const uri = `at://${session.did}/com.example.atmusic.scrobble/r01`;

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.removeItem('atmusic:scrobble-draft');
});
describe('web/test/routes/scrobble.test.tsx', () => {
  it('invalid input shows field errors and does not create a scrobble operation', async () => {
    const submissions: unknown[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = new URL(String(input), 'https://music.test').pathname;
      if (path === '/api/v1/auth/session') return Response.json(session);
      if (path === '/api/v1/scrobbles' && init.method === 'POST') {
        submissions.push(JSON.parse(String(init.body)));
        const id = `op-${submissions.length}`;
        return Response.json({ operation: { ...operation, id, state: 'queued' } }, { status: 202 });
      }
      if (path.startsWith('/api/v1/operations/'))
        return Response.json({ ...operation, id: path.split('/').at(-1), state: 'queued' });
      throw new Error(`unexpected request ${path}`);
    });
    const outbox = new OutboxService(session, 'com.example.atmusic');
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
    const state = createAppState();
    setSession(state, session);
    const root = document.createElement('div');
    render(
      <AppStateContext.Provider value={state}>
        <ServicesProvider value={services}>
          <ScrobbleForm outbox={outbox} />
        </ServicesProvider>
      </AppStateContext.Provider>,
      root,
    );
    const submit = () =>
      root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const fill = (fields: Record<string, string>) => {
      for (const [name, value] of Object.entries(fields)) {
        const input = root.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    };
    const fieldErrors = () =>
      [...root.querySelectorAll<HTMLElement>('[data-field-error]')].map((e) => [e.dataset.fieldError, e.textContent]);
    submit();
    await vi.waitFor(() => expect(root.querySelectorAll('[data-field-error]').length).toBeGreaterThan(0));
    expect(root.querySelector('[data-field-error="artist"]')?.textContent).toContain('Enter the artist');
    expect(root.querySelector('[data-field-error="track"]')?.textContent).toContain('Enter the track');

    const fields = {
      artist: 'Björk',
      track: 'Jóga',
      album: 'Homogenic',
      listenedAt: toLocalInput(Date.parse('2026-01-15T11:00:00Z')),
      recordingMbid: '13f12616-51d7-4023-a70b-a288ced4693a',
    };
    for (const durationSeconds of ['0', '86401']) {
      fill({ ...fields, durationSeconds });
      submit();
      await vi.waitFor(() =>
        expect(fieldErrors()).toEqual([['durationSeconds', 'expected an integer between 1 and 86400']]),
      );
      fill({ durationSeconds: '' });
      await new Promise((done) => setTimeout(done, 20));
    }
    expect(submissions).toEqual([]);

    for (const [index, durationSeconds] of [1, 86_400].entries()) {
      fill({ ...fields, durationSeconds: String(durationSeconds) });
      submit();
      await vi.waitFor(() => expect(submissions).toHaveLength(index + 1));
      expect(submissions[index]).toEqual({ ...fields, listenedAt: '2026-01-15T11:00:00Z', durationSeconds });
      // The form empties once the write is accepted.
      await vi.waitFor(() => expect(root.querySelector<HTMLInputElement>('input[name="artist"]')?.value).toBe(''));
      expect(fieldErrors()).toEqual([]);
    }
    render(null, root);
    await outbox.stop();
  });

  it('a late submit response cannot clear a newer draft after the form remounts', async () => {
    const outbox = new OutboxService(session, 'com.example.atmusic');
    let complete!: (value: { ok: true; op: OutboxOperation }) => void;
    outbox.scrobble = vi.fn(() => new Promise<{ ok: true; op: OutboxOperation }>((resolve) => (complete = resolve)));
    const state = createAppState();
    setSession(state, session);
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
    const renderForm = () =>
      render(
        <AppStateContext.Provider value={state}>
          <ServicesProvider value={services}>
            <ScrobbleForm outbox={outbox} />
          </ServicesProvider>
        </AppStateContext.Provider>,
        root,
      );
    renderForm();
    const artist = root.querySelector<HTMLInputElement>('input[name="artist"]')!;
    const track = root.querySelector<HTMLInputElement>('input[name="track"]')!;
    artist.value = 'Submitted Artist';
    artist.dispatchEvent(new Event('input', { bubbles: true }));
    track.value = 'Submitted Track';
    track.dispatchEvent(new Event('input', { bubbles: true }));
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(outbox.scrobble).toHaveBeenCalledTimes(1));

    render(null, root);
    renderForm();
    const restoredArtist = root.querySelector<HTMLInputElement>('input[name="artist"]')!;
    restoredArtist.value = 'Newer Artist';
    restoredArtist.dispatchEvent(new Event('input', { bubbles: true }));
    const newerRevision = state.scrobbleDraft.value?.revision;
    complete({
      ok: true,
      op: {
        id: 'late-op',
        did: session.did,
        kind: 'scrobble_create',
        uri,
        state: 'queued',
        seq: 1,
        dueAt: Date.now() + 2_000,
        attempts: 1,
        notified: true,
        polls: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    await vi.waitFor(() =>
      expect(root.querySelector<HTMLInputElement>('input[name="artist"]')?.value).toBe('Newer Artist'),
    );
    expect(state.scrobbleDraft.value?.revision).toBe(newerRevision);
    expect(state.scrobbleDraft.value?.values.artist).toBe('Newer Artist');
    render(null, root);
    await outbox.stop();
  });

  it('restores the same-account draft after reauthentication and app recreation with a fresh write intent', async () => {
    sessionStorage.removeItem('atmusic:scrobble-draft');
    sessionClient().unauthorized();
    const keys: string[] = [];
    let sessionReads = 0;
    let writeCount = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input), 'https://music.test');
      if (url.pathname === '/api/v1/auth/session') {
        sessionReads += 1;
        return Response.json({ ...session, csrfToken: `csrf-${sessionReads}` });
      }
      if (url.pathname === '/api/v1/scrobbles') {
        writeCount += 1;
        keys.push(new Headers(init.headers).get('Idempotency-Key') ?? '');
        if (writeCount === 1) {
          return Response.json({ error: { code: 'session_expired', message: 'session expired' } }, { status: 401 });
        }
        return Response.json(
          {
            operation: {
              ...operation,
              id: 'op-after-reauth',
              state: 'queued',
            },
          },
          { status: 202 },
        );
      }
      throw new Error(`unexpected request ${url.pathname}`);
    });

    const state = createAppState();
    state.meta.value = {
      name: 'atproto_music',
      version: 'test',
      stage: 'product',
      capabilities: ['read', 'publication'],
      lexiconPrefix: 'com.example.atmusic',
      indexing: { state: 'current', caughtUp: true, lastIndexedAt: null, lagSeconds: 0 },
    };
    const updateState = sessionClient().subscribe((current, reauthRequired, kind) => {
      setSession(state, current, null, { reauthRequired, kind });
    });
    const stopListening = listenForSessionReady(sessionClient());
    vi.spyOn(state.api, 'profile').mockRejectedValue(new Error('profile unavailable'));
    const outboxes: OutboxService[] = [];
    const services: ScreenServices = {
      clock: { nowMs: () => Date.parse('2026-01-15T12:00:00Z') },
      random: { bytes: (n) => new Uint8Array(n), float: () => 0 },
      ticker: { every: () => () => undefined },
      session: async () => ({
        signIn: async () => undefined,
        signOut: async () => undefined,
        expiry: async () => null,
      }),
      outbox: async ({ session: current, prefix }) => {
        const next = new OutboxService(current, prefix);
        outboxes.push(next);
        return next;
      },
      closeOutbox: async () => {
        await Promise.all(outboxes.map((outbox) => outbox.stop()));
      },
    };
    const root = document.createElement('div');
    document.body.append(root);
    try {
      await sessionClient().getSession();
      (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL('https://music.test/scrobble');
      render(
        <ServicesProvider value={services}>
          <App state={state} loadMetaOnMount={false} />
        </ServicesProvider>,
        root,
      );
      await vi.waitFor(() => expect(root.querySelector('input[name="artist"]')).not.toBeNull());

      const artist = root.querySelector<HTMLInputElement>('input[name="artist"]')!;
      const track = root.querySelector<HTMLInputElement>('input[name="track"]')!;
      artist.value = 'Draft Artist';
      artist.dispatchEvent(new Event('input', { bubbles: true }));
      track.value = 'Draft Track';
      track.dispatchEvent(new Event('input', { bubbles: true }));
      const persistedDraft = sessionStorage.getItem('atmusic:scrobble-draft');
      expect(persistedDraft).toContain('Draft Artist');
      expect(persistedDraft).not.toContain(session.csrfToken);
      root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

      await vi.waitFor(() => expect(root.textContent).toContain('Sign in to publish scrobbles'));
      expect(root.querySelector('input[name="artist"]')).toBeNull();
      expect(root.querySelector('button[type="submit"]')).toBeNull();
      expect(state.reauthRequired.value).toBe(true);
      expect(state.scrobbleDraft.value).toEqual({
        did: session.did,
        revision: expect.any(Number),
        values: expect.objectContaining({ artist: 'Draft Artist', track: 'Draft Track' }),
      });

      // The callback in the separate OAuth context signals the parent tab to
      // refresh its cookie session. The nonsecret draft remains tab-local.
      announceSessionReady();
      await vi.waitFor(() => expect(root.querySelector('input[name="artist"]')).not.toBeNull());
      expect(root.querySelector<HTMLInputElement>('input[name="artist"]')?.value).toBe('Draft Artist');
      expect(root.querySelector<HTMLInputElement>('input[name="track"]')?.value).toBe('Draft Track');
      expect(root.textContent).not.toContain('Loading your outbox');

      root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await vi.waitFor(() => {
        expect(writeCount).toBe(2);
        expect(state.scrobbleDraft.value).toBeNull();
      });
      expect(sessionStorage.getItem('atmusic:scrobble-draft')).toBeNull();
      expect(keys[0]).toBeTruthy();
      expect(keys[1]).toBeTruthy();
      expect(keys[1]).not.toBe(keys[0]);
      expect(outboxes.length).toBeGreaterThanOrEqual(2);
    } finally {
      updateState();
      stopListening();
      sessionClient().unauthorized();
      render(null, root);
      await Promise.all(outboxes.map((outbox) => outbox.stop()));
      root.remove();
      sessionStorage.clear();
    }
  });

  it('submitting the form posts with a fresh Idempotency-Key and shows queued, published, then indexed from operation and record-status polling', async () => {
    let operationPoll = 0;
    const requests: { path: string; init: RequestInit }[] = [];
    const fetcher = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
      const path = new URL(String(input), 'https://music.test').pathname;
      requests.push({ path, init });
      if (path === '/api/v1/auth/session') return Response.json(session);
      if (path === '/api/v1/scrobbles')
        return Response.json({ operation: { ...operation, state: 'queued' } }, { status: 202 });
      if (path === '/api/v1/operations/op-123') {
        operationPoll++;
        return Response.json({
          ...operation,
          state: operationPoll === 1 ? 'queued' : 'succeeded',
          uri,
        });
      }
      if (path === '/api/v1/records/status') return Response.json({ uri, state: 'indexed' });
      throw new Error(`unexpected request ${path}`);
    };
    vi.stubGlobal('fetch', fetcher);
    const outbox = new OutboxService(session, 'com.example.atmusic');
    const result = await outbox.scrobble({ artist: 'Artist', track: 'Track', listenedAt: '2026-01-15T12:00:00Z' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('write was rejected');
    expect((await outbox.list())[0]?.state).toBe('queued');
    const write = requests.find((request) => request.path === '/api/v1/scrobbles');
    expect(write?.init.method).toBe('POST');
    expect(new Headers(write?.init.headers).get('Idempotency-Key')).toBeTruthy();
    await outbox.refresh();
    expect((await outbox.list())[0]?.state).toBe('queued');
    await outbox.refresh();
    expect((await outbox.list())[0]?.state).toBe('indexed');
    expect(requests.filter((request) => request.path === '/api/v1/operations/op-123')).toHaveLength(2);
    expect(requests.some((request) => request.path === '/api/v1/records/status')).toBe(true);
    await outbox.stop();
  });

  it('excluded or failed status shows the failure code, stops polling and never shows published success', async ({
    signal,
  }) => {
    const outcomes = [
      {
        end: { state: 'failed', error: 'remote_invalid' },
        record: null,
        text: 'Scrobble failed (remote_invalid)',
        tone: 'failed',
      },
      {
        end: { state: 'succeeded', uri },
        record: { uri, state: 'excluded', reason: 'record_not_visible' },
        text: 'Excluded by the index: record_not_visible (record_excluded)',
        tone: 'failed',
      },
      {
        end: { state: 'succeeded', uri },
        record: { uri, state: 'indexed' },
        text: 'Indexed: visible in your public history',
        tone: 'success',
      },
    ];
    const owner = ownTest(signal);
    for (const { end, record, text, tone } of outcomes) {
      sessionStorage.clear();
      sessionClient().unauthorized();
      let current: Record<string, unknown> = { state: 'queued' };
      let polls = 0;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const path = new URL(String(input), 'https://music.test').pathname;
        if (path === '/api/v1/auth/session') return Response.json(session);
        if (path === '/api/v1/scrobbles') return Response.json({ operation: { ...operation, ...current } });
        if (path === '/api/v1/operations/op-123') {
          polls++;
          return Response.json({ ...operation, ...current });
        }
        if (path === '/api/v1/records/status' && record !== null) return Response.json(record);
        throw new Error(`unexpected request ${path}`);
      });
      const { services, tick, active } = manualServices();
      const app = mountOwned(
        owner,
        '/scrobble',
        async (input) =>
          String(input).endsWith('/meta')
            ? Response.json({ ...META, capabilities: [...META.capabilities, 'publication'] })
            : undefined,
        services,
      );
      setSession(app.state, session);
      await settleRouteImport();
      await vi.waitFor(() => expect(app.root.querySelector('input[name="artist"]')).not.toBeNull());
      for (const name of ['artist', 'track']) {
        const input = app.root.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
        input.value = `Some ${name}`;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      app.root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const status = () => app.root.querySelector<HTMLElement>('li[data-op-id] .op-status');
      await vi.waitFor(() => expect(status()?.textContent).toBe('Scrobble queued'));

      // Still pending at the server: another poll, the same words.
      await vi.waitFor(() => expect(active()).toBe(1));
      const pending = polls;
      tick();
      await vi.waitFor(() => expect(polls).toBeGreaterThan(pending));
      expect([status()?.textContent, status()?.dataset.tone]).toEqual(['Scrobble queued', 'pending']);

      current = end;
      tick();
      await vi.waitFor(() => expect(status()?.textContent).toBe(text));
      expect(status()?.dataset.tone).toBe(tone);
      await vi.waitFor(() => expect(active()).toBe(0));
      const settled = polls;
      tick();
      await new Promise((done) => setTimeout(done, 20));
      expect(polls).toBe(settled);
      expect(status()?.textContent).toBe(text);
      app.cleanup();
      await services.closeOutbox();
    }
    sessionStorage.clear();
    sessionClient().unauthorized();
  });

  it('cancels an in-flight operation poll when the page service stops', async () => {
    let pollSignal: AbortSignal | undefined;
    const row = {
      id: 'op-pending',
      kind: 'scrobble.create',
      origin: 'web',
      attempts: 0,
      uri,
      state: 'queued',
      createdAt: '2026-01-15T12:00:00Z',
      updatedAt: '2026-01-15T12:00:00Z',
    };
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = new URL(String(input), 'https://music.test').pathname;
      if (path === '/api/v1/auth/session') return Response.json(session);
      if (path === '/api/v1/scrobbles') return Response.json({ operation: row }, { status: 202 });
      return new Promise<Response>((_resolve, reject) => {
        pollSignal = init.signal ?? undefined;
        pollSignal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    });
    const outbox = new OutboxService(session, 'com.example.atmusic');
    await outbox.scrobble({ artist: 'Artist', track: 'Track', listenedAt: '2026-01-15T12:00:00Z' });
    const poll = outbox.refresh();
    await vi.waitFor(() => expect(pollSignal).toBeDefined());
    await outbox.stop();
    await poll;
    expect(pollSignal?.aborted).toBe(true);
  });
});
