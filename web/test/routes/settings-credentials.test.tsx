import { render } from 'preact';
import { afterEach, expect, it, vi } from 'vitest';
import type { Credentials } from '../../src/api/account';
import SettingsCredentials from '../../src/routes/settings-credentials';
import type { Session } from '../../src/session/client';
import { AppStateContext, createAppState, setSession } from '../../src/state/store';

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

/** Holds every credentials read (and, when asked, app-password create) until the test settles it. */
function mount() {
  const reads: Array<(response: Response) => Promise<void>> = [];
  const creates: Array<(response: Response) => Promise<void>> = [];
  const hold = (queue: typeof reads) =>
    new Promise<Response>((resolve) => {
      queue.push(async (response) => {
        resolve(response);
        await new Promise((done) => setTimeout(done, 20));
      });
    });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/auth/session') return Response.json(alice);
    if (path === '/api/v1/account/credentials') return hold(reads);
    if (path === '/api/v1/account/app-passwords') return hold(creates);
    throw new Error(`unexpected request ${path}`);
  });
  const state = createAppState();
  setSession(state, alice);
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
    loading: () => root.querySelector('[data-state="loading"]'),
    alert: () => root.querySelector('[role="alert"]'),
    retry: () => root.querySelector<HTMLButtonElement>('[role="alert"] button')!,
    unmount: () => render(null, root),
  };
}

afterEach(() => vi.unstubAllGlobals());

it('hides the previous account’s credentials when the replacement account’s request fails', async () => {
  const { root, state, reads, loading, alert, unmount } = mount();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  await reads[0]!(Response.json(credentials('alice')));
  for (const label of ['alice-password', 'alice-token', 'alice-app', 'alice-client'])
    expect(root.textContent).toContain(label);

  setSession(state, bob);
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
    const { root, state, reads, alert, unmount } = mount();
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    setSession(state, bob);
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
    const { root, state, reads, creates, alert, loading, unmount } = mount();
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    await reads[0]!(Response.json(credentials('alice')));
    const input = root.querySelector<HTMLInputElement>('#credential-label')!;
    input.value = 'desktop';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('form button')!.disabled).toBe(false));
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(creates).toHaveLength(1));

    setSession(state, bob);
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
  const { root, reads, loading, alert, retry, unmount } = mount();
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
