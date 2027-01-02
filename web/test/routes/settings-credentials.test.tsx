import { render } from 'preact';
import { afterEach, expect, it, vi } from 'vitest';
import type { Credentials } from '../../src/api/account';
import SettingsCredentials from '../../src/routes/settings-credentials';
import type { Session } from '../../src/session/client';
import { AppStateContext, createAppState, setSession } from '../../src/state/store';
import { signIn, stubServer } from '../cookie-session';

const alice: Session = {
  did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
  handle: 'alice.test',
  username: 'alice',
  csrfToken: 'csrf-alice',
  status: 'active',
  expiresAt: '2026-12-01T00:00:00Z',
};
const bob: Session = {
  ...alice,
  did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb',
  handle: 'bob.test',
  username: 'bob',
  csrfToken: 'csrf-bob',
};

function credentials(name: string): Credentials {
  const createdAt = '2026-01-01T00:00:00Z';
  return {
    appPasswords: [{ id: `${name}-pw`, label: `${name}-password`, createdAt, lastUsedAt: null }],
    listenbrainzTokens: [{ id: `${name}-token`, label: `${name}-token`, createdAt, lastUsedAt: null }],
    lastfmApps: [{ apiKey: `${name}-key`, name: `${name}-app`, createdAt }],
    lastfmSessions: [
      { id: `${name}-session`, apiKey: `${name}-key`, clientName: `${name}-client`, createdAt, lastUsedAt: null },
    ],
  };
}

const unavailable = () => Response.json({ error: 'unavailable' }, { status: 503 });

const createdAt = '2026-01-01T00:00:00Z';
const KINDS = [
  {
    kind: 'app password',
    input: '#credential-label',
    created: { id: 'new', label: 'desktop', password: 'secret-value', createdAt },
  },
  {
    kind: 'ListenBrainz token',
    input: '#token-label',
    created: { id: 'new', label: 'desktop', token: 'secret-value', createdAt },
  },
  {
    kind: 'Last.fm app',
    input: '#lastfm-app-name',
    created: { apiKey: 'new-key', sharedSecret: 'secret-value', name: 'desktop', createdAt },
  },
];

/** Holds every credentials read and every mutation until the test settles it. */
async function mount() {
  const reads: Array<(response: Response) => Promise<void>> = [];
  const creates: typeof reads = [];
  const revokes: typeof reads = [];
  const hold = (queue: typeof reads) =>
    new Promise<Response>((resolve) => {
      queue.push(async (response) => {
        resolve(response);
        await new Promise((done) => setTimeout(done, 20));
      });
    });
  stubServer(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/account/credentials') return hold(reads);
    if (/^\/api\/v1\/account\/(app-passwords|listenbrainz-tokens|lastfm-apps)$/.test(path)) return hold(creates);
    if (/^\/api\/v1\/account\/(app-passwords|listenbrainz-tokens|lastfm-sessions)\//.test(path)) return hold(revokes);
    throw new Error(`unexpected request ${path}`);
  });
  const state = createAppState();
  await signIn(alice, state);
  const root = document.createElement('div');
  render(
    <AppStateContext.Provider value={state}>
      <SettingsCredentials />
    </AppStateContext.Provider>,
    root,
  );
  return {
    root,
    state,
    reads,
    creates,
    revokes,
    /** Submits the form that owns `selector` once its button is enabled. */
    submit: async (selector: string) => {
      const input = await vi.waitFor(() => {
        const found = root.querySelector<HTMLInputElement>(selector);
        expect(found).not.toBeNull();
        return found!;
      });
      input.value = 'desktop';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const form = input.closest('form')!;
      await vi.waitFor(() => expect(form.querySelector('button')!.disabled).toBe(false));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    },
    secrets: () => [...root.querySelectorAll<HTMLInputElement>('input[readonly]')].map((input) => input.value),
    revokeButtons: () => [...root.querySelectorAll('button')].filter((button) => button.textContent === 'Revoke'),
    loading: () => root.querySelector('[data-state="loading"]'),
    alert: () => root.querySelector('[role="alert"]'),
    retry: () => root.querySelector<HTMLButtonElement>('[role="alert"] button')!,
    unmount: () => render(null, root),
  };
}

afterEach(() => vi.unstubAllGlobals());

it('hides the previous account’s credentials when the replacement account’s request fails', async () => {
  const { root, state, reads, loading, alert, unmount } = await mount();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  await reads[0]!(Response.json(credentials('alice')));
  for (const label of ['alice-password', 'alice-token', 'alice-app', 'alice-client'])
    expect(root.textContent).toContain(label);

  await signIn(bob, state);
  await vi.waitFor(() => expect(reads).toHaveLength(2));
  expect(root.textContent).not.toContain('alice-');
  expect(loading()).not.toBeNull();
  await reads[1]!(unavailable());
  expect(alert()).not.toBeNull();
  expect(loading()).toBeNull();
  expect(root.textContent).not.toContain('alice-');
  unmount();
});

it('ignores credentials responses and failures that belong to an earlier session', async () => {
  for (const late of [() => Response.json(credentials('alice')), unavailable]) {
    const { root, state, reads, alert, unmount } = await mount();
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    await signIn(bob, state);
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    await reads[1]!(Response.json(credentials('bob')));
    await reads[0]!(late());
    expect(root.textContent).toContain('bob-password');
    expect(root.textContent).not.toContain('alice-');
    expect(alert()).toBeNull();
    unmount();
  }
});

it('keeps a failed action of the previous account away from the next account’s own result', async () => {
  for (const nextRead of [() => Response.json(credentials('bob')), unavailable]) {
    const { root, state, reads, creates, alert, loading, unmount } = await mount();
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    await reads[0]!(Response.json(credentials('alice')));
    const input = root.querySelector<HTMLInputElement>('#credential-label')!;
    input.value = 'desktop';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('form button')!.disabled).toBe(false));
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(creates).toHaveLength(1));

    await signIn(bob, state);
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    await reads[1]!(nextRead());
    const loadFailed = alert() !== null;
    await creates[0]!(unavailable());
    expect(alert() !== null).toBe(loadFailed);
    expect(loading()).toBeNull();
    expect(root.textContent?.includes('bob-password')).toBe(!loadFailed);
    unmount();
  }
});

it('shows loading only while a credentials request is pending', async () => {
  const { root, reads, loading, alert, retry, unmount } = await mount();
  expect(loading()).not.toBeNull();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  await reads[0]!(unavailable());
  expect(alert()).not.toBeNull();
  expect(loading()).toBeNull();

  retry().click();
  await vi.waitFor(() => expect(reads).toHaveLength(2));
  await vi.waitFor(() => expect(loading()).not.toBeNull());
  await reads[1]!(unavailable());
  expect(loading()).toBeNull();

  retry().click();
  await vi.waitFor(() => expect(reads).toHaveLength(3));
  await reads[2]!(Response.json(credentials('alice')));
  expect(root.textContent).toContain('alice-password');
  expect(alert()).toBeNull();
  expect(loading()).toBeNull();
  unmount();
});

/** Publishes a session, waits for the page to ask for its credentials and answers with them. */
async function enter(page: Awaited<ReturnType<typeof mount>>, session: Session) {
  const before = page.reads.length;
  await signIn(session, page.state);
  await vi.waitFor(() => expect(page.reads).toHaveLength(before + 1));
  await page.reads[before]!(Response.json(credentials(session.username)));
  expect(page.root.textContent).toContain(`${session.username}-password`);
}

const signedOut = (page: Awaited<ReturnType<typeof mount>>) =>
  vi.waitFor(() => expect(page.root.textContent).toContain('Sign in to manage credentials.'));

for (const { kind, input, created } of KINDS) {
  const showSecret = async () => {
    const page = await mount();
    await vi.waitFor(() => expect(page.reads).toHaveLength(1));
    await page.reads[0]!(Response.json(credentials('alice')));
    await page.submit(input);
    await vi.waitFor(() => expect(page.creates).toHaveLength(1));
    await page.creates[0]!(Response.json(created));
    await vi.waitFor(() => expect(page.reads).toHaveLength(2));
    await page.reads[1]!(Response.json(credentials('alice')));
    expect(page.secrets()).toContain('secret-value');
    return page;
  };

  it(`drops a shown ${kind} for good when its session ends or is replaced`, async () => {
    const departures: Array<(page: Awaited<ReturnType<typeof mount>>) => Promise<void>> = [
      (page) => enter(page, bob),
      async (page) => {
        setSession(page.state, null);
        await signedOut(page);
      },
      // Replaced before the page can render the signed-out state.
      async (page) => setSession(page.state, null),
      async (page) => setSession(page.state, bob),
    ];
    for (const depart of departures)
      for (const next of [{ ...alice }, { ...alice, csrfToken: 'csrf-alice-2' }]) {
        const page = await showSecret();
        await depart(page);
        await enter(page, next);
        expect(page.secrets()).toEqual([]);
        page.unmount();
      }
    const page = await showSecret();
    await enter(page, { ...alice, csrfToken: 'csrf-alice-2' });
    expect(page.secrets()).toEqual([]);
    page.unmount();
  });

  it(`never shows a ${kind} whose create finishes after its session`, async () => {
    for (const away of [null, bob])
      for (const finish of ['away', 'back'] as const) {
        const page = await mount();
        await vi.waitFor(() => expect(page.reads).toHaveLength(1));
        await page.reads[0]!(Response.json(credentials('alice')));
        await page.submit(input);
        await vi.waitFor(() => expect(page.creates).toHaveLength(1));
        if (away === null) {
          setSession(page.state, null);
          await signedOut(page);
        } else await enter(page, away);
        if (finish === 'away') await page.creates[0]!(Response.json(created));
        await enter(page, { ...alice, csrfToken: 'csrf-alice-2' });
        const reads = page.reads.length;
        if (finish === 'back') await page.creates[0]!(Response.json(created));
        expect(page.secrets()).toEqual([]);
        expect(page.reads).toHaveLength(reads);
        expect(page.alert()).toBeNull();
        page.unmount();
      }
  });

  it(`keeps a ${kind}, its pending create and the list when the same session is published again`, async () => {
    const page = await mount();
    await vi.waitFor(() => expect(page.reads).toHaveLength(1));
    await page.reads[0]!(Response.json(credentials('alice')));
    const republish = async (expiresAt: string) => {
      const reads = page.reads.length;
      setSession(page.state, { ...alice, expiresAt });
      await new Promise((done) => setTimeout(done, 20));
      expect(page.reads).toHaveLength(reads);
      expect(page.root.textContent).toContain('alice-password');
    };
    await page.submit(input);
    await vi.waitFor(() => expect(page.creates).toHaveLength(1));
    await republish('2026-12-02T00:00:00Z');
    expect(page.revokeButtons().every((button) => button.disabled)).toBe(true);
    await page.creates[0]!(Response.json(created));
    await vi.waitFor(() => expect(page.reads).toHaveLength(2));
    await page.reads[1]!(Response.json(credentials('alice')));
    expect(page.secrets()).toContain('secret-value');
    await republish('2026-12-03T00:00:00Z');
    expect(page.secrets()).toContain('secret-value');
    page.unmount();
  });
}

it('a late create of the previous account neither reads credentials for the next account nor reports an error', async () => {
  const page = await mount();
  await vi.waitFor(() => expect(page.reads).toHaveLength(1));
  await page.reads[0]!(Response.json(credentials('alice')));
  await page.submit('#credential-label');
  await vi.waitFor(() => expect(page.creates).toHaveLength(1));
  await enter(page, bob);
  await page.creates[0]!(Response.json(KINDS[0]!.created));
  expect(page.reads).toHaveLength(2);
  expect(page.alert()).toBeNull();
  expect(page.root.textContent).toContain('bob-password');
  page.unmount();
});

it('a pending action disables only its own session’s buttons, and its end does not enable another session’s', async () => {
  const page = await mount();
  const allDisabled = () => page.revokeButtons().map((button) => button.disabled);
  await vi.waitFor(() => expect(page.reads).toHaveLength(1));
  await page.reads[0]!(Response.json(credentials('alice')));
  page.revokeButtons()[0]!.click();
  await vi.waitFor(() => expect(page.revokes).toHaveLength(1));
  await vi.waitFor(() => expect(allDisabled()).toEqual([true, true, true]));

  await enter(page, { ...alice, csrfToken: 'csrf-alice-2' });
  expect(allDisabled()).toEqual([false, false, false]);
  page.revokeButtons()[1]!.click();
  await vi.waitFor(() => expect(page.revokes).toHaveLength(2));
  await vi.waitFor(() => expect(allDisabled()).toEqual([true, true, true]));
  await page.revokes[0]!(new Response(null, { status: 204 }));
  expect(allDisabled()).toEqual([true, true, true]);
  expect(page.reads).toHaveLength(2);
  await page.revokes[1]!(new Response(null, { status: 204 }));
  await vi.waitFor(() => expect(page.reads).toHaveLength(3));
  await page.reads[2]!(Response.json(credentials('alice')));
  expect(allDisabled()).toEqual([false, false, false]);
  page.unmount();
});

it('a failed action’s error ends with its session and does not return with the account', async () => {
  const page = await mount();
  await vi.waitFor(() => expect(page.reads).toHaveLength(1));
  await page.reads[0]!(Response.json(credentials('alice')));
  await page.submit('#credential-label');
  await vi.waitFor(() => expect(page.creates).toHaveLength(1));
  await page.creates[0]!(unavailable());
  expect(page.alert()).not.toBeNull();
  await signIn(bob, page.state);
  await vi.waitFor(() => expect(page.reads).toHaveLength(2));
  expect(page.alert()).toBeNull();
  await signIn(alice, page.state);
  await vi.waitFor(() => expect(page.reads).toHaveLength(3));
  expect(page.alert()).toBeNull();
  page.unmount();
});

it('a credentials read that was already pending does not clear a failed action’s error', async () => {
  const page = await mount();
  await vi.waitFor(() => expect(page.reads).toHaveLength(1));
  await page.submit('#credential-label');
  await vi.waitFor(() => expect(page.creates).toHaveLength(1));
  await page.creates[0]!(unavailable());
  expect(page.alert()).not.toBeNull();
  await page.reads[0]!(Response.json(credentials('alice')));
  expect(page.root.textContent).toContain('alice-password');
  expect(page.alert()).not.toBeNull();
  page.unmount();
});

it('starts one action at a time, so no secret is replaced before it is shown', async () => {
  const page = await mount();
  await vi.waitFor(() => expect(page.reads).toHaveLength(1));
  await page.reads[0]!(Response.json(credentials('alice')));
  await page.submit('#credential-label');
  page.root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(page.creates.length).toBeGreaterThan(0));
  await new Promise((done) => setTimeout(done, 20));
  expect(page.creates).toHaveLength(1);
  page.unmount();
});
