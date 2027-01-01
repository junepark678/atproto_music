import { render } from 'preact';
import { afterEach, expect, it, vi } from 'vitest';
import LastfmAuthorize from '../../src/routes/lastfm-authorize';
import type { Session } from '../../src/session/client';
import { AppStateContext, createAppState, setSession } from '../../src/state/store';
import { setTimeZonePreference } from '../../src/state/time-zone';

const session: Session = {
  did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
  handle: 'alice.test',
  username: 'alice',
  csrfToken: 'csrf',
  status: 'active',
  expiresAt: '2026-12-01T00:00:00Z',
};

function mount() {
  const state = createAppState();
  setSession(state, session);
  const root = document.createElement('div');
  render(
    <AppStateContext.Provider value={state}>
      <LastfmAuthorize />
    </AppStateContext.Provider>,
    root,
  );
  return root;
}

afterEach(() => {
  setTimeZonePreference('auto');
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('the page shows the client name, labelled unverified unless it is an issued app, the token request time and the callback host; approve posts /api/v1/lastfm/authorize and navigates to the returned redirect; deny stays on the page', async () => {
  window.history.replaceState(
    null,
    '',
    '/lastfm/authorize?api_key=unissued&token=request-token&cb=https%3A%2F%2Fdesktop.example%2Fcallback%3Fsource%3Dapp',
  );
  const fetcher = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/auth/session') return Response.json(session);
    if (path === '/api/v1/account/credentials')
      return Response.json({
        appPasswords: [],
        listenbrainzTokens: [],
        lastfmApps: [],
        lastfmSessions: [],
      });
    if (path === '/api/v1/lastfm/authorize' && init.method === 'POST')
      return Response.json({ token: 'approved-token' });
    throw new Error(`unexpected request ${init.method ?? 'GET'} ${path}`);
  });
  vi.stubGlobal('fetch', fetcher);
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
  const root = mount();
  await vi.waitFor(() => expect(root.textContent).toContain('Unverified application'));
  expect(root.textContent).toContain('desktop.example');
  expect(root.textContent).toContain('Requested');
  expect(root.textContent).not.toContain('request-token');
  expect(root.querySelector('button')?.textContent).toBe('Deny');

  const buttons = root.querySelectorAll('button');
  (buttons[1] as HTMLButtonElement).click();
  await vi.waitFor(() =>
    expect(assign).toHaveBeenCalledWith('https://desktop.example/callback?source=app&token=approved-token'),
  );
  expect(fetcher).toHaveBeenCalledWith(
    '/api/v1/lastfm/authorize',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ apiKey: 'unissued', token: 'request-token' }) }),
  );
  render(null, root);
  assign.mockRestore();

  window.history.replaceState(null, '', '/lastfm/authorize?api_key=unissued');
  const denyRoot = mount();
  await vi.waitFor(() => expect(denyRoot.textContent).toContain('Unverified application'));
  const requestsBeforeDeny = fetcher.mock.calls.filter(
    ([input]) => String(input) === '/api/v1/lastfm/authorize',
  ).length;
  (denyRoot.querySelector('button') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(denyRoot.textContent).toContain('Authorization denied.'));
  expect(fetcher.mock.calls.filter(([input]) => String(input) === '/api/v1/lastfm/authorize')).toHaveLength(
    requestsBeforeDeny,
  );
  render(null, denyRoot);
});

it('a changed time zone shows the same request moment in the new zone', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ lastfmApps: [] }));
  const opened = Date.parse('2026-01-15T11:00:00Z');
  const now = vi.spyOn(Date, 'now').mockReturnValue(opened);
  const shownIn = (timeZone: string) =>
    new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(opened);
  const root = mount();
  await vi.waitFor(() => expect(root.textContent).toContain('Unverified application'));
  expect(root.querySelectorAll('dd')[1]?.textContent).toContain(shownIn('UTC'));
  now.mockReturnValue(opened + 25 * 60_000);
  setTimeZonePreference('Asia/Tokyo');
  await vi.waitFor(() => expect(root.querySelectorAll('dd')[1]?.textContent).toContain(shownIn('Asia/Tokyo')));
  render(null, root);
});

it('the page adds no second main landmark', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({ lastfmApps: [{ apiKey: 'issued', name: 'Desktop', createdAt: '' }] }),
  );
  window.history.replaceState(null, '', '/lastfm/authorize?api_key=issued');
  const root = mount();
  await vi.waitFor(() => expect(root.textContent).toContain('Desktop'));
  expect(root.querySelector('main')).toBeNull();
  expect(root.querySelector('section')?.getAttribute('aria-labelledby')).toBe('page-title');
  render(null, root);
});

const bob: Session = {
  ...session,
  did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb',
  handle: 'bob.test',
  username: 'bob',
  csrfToken: 'csrf-bob',
};
const issued = (name: string) => Response.json({ lastfmApps: [{ apiKey: 'issued', name, createdAt: '' }] });

/** Holds every credentials read and approval until the test settles it. */
function mountHeld() {
  window.history.replaceState(null, '', '/lastfm/authorize?api_key=issued&cb=https%3A%2F%2Fdesktop.example%2Fcb');
  const reads: Array<(response: Response) => Promise<void>> = [];
  const approvals: typeof reads = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://music.test').pathname;
    if (path === '/api/v1/auth/session') return Promise.resolve(Response.json(session));
    return new Promise<Response>((resolve) => {
      (path === '/api/v1/lastfm/authorize' ? approvals : reads).push(async (response) => {
        resolve(response);
        await new Promise((done) => setTimeout(done, 20));
      });
    });
  });
  const state = createAppState();
  setSession(state, session);
  const root = document.createElement('div');
  render(
    <AppStateContext.Provider value={state}>
      <LastfmAuthorize />
    </AppStateContext.Provider>,
    root,
  );
  return { root, state, reads, approvals };
}

it('ignores application details and failures that an earlier session asked for', async () => {
  for (const late of [() => issued('Alice app'), () => Response.json({}, { status: 503 })]) {
    const { root, state, reads } = mountHeld();
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    setSession(state, bob);
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    await reads[1]!(issued('Bob app'));
    await reads[0]!(late());
    expect(root.textContent).toContain('Bob app');
    expect(root.textContent).not.toContain('Alice app');
    expect(root.querySelector('[role="alert"]')).toBeNull();
    render(null, root);
  }
});

it('an approval that finishes after its session neither redirects, reports an error nor blocks the next session', async () => {
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
  for (const late of [() => Response.json({ token: 'approved' }), () => Response.json({}, { status: 503 })]) {
    const { root, state, reads, approvals } = mountHeld();
    const approve = () => root.querySelectorAll('button')[1] as HTMLButtonElement;
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    await reads[0]!(issued('Desktop'));
    approve().click();
    await vi.waitFor(() => expect(approvals).toHaveLength(1));
    setSession(state, { ...session, csrfToken: 'csrf-2' });
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    await reads[1]!(issued('Desktop'));
    expect(approve().disabled).toBe(false);
    await approvals[0]!(late());
    expect(assign).not.toHaveBeenCalled();
    expect(root.querySelector('[role="alert"]')).toBeNull();
    render(null, root);
  }
});
