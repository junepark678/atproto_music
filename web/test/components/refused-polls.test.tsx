// A polled read that is refused (429 or 503) waits for its Retry-After.
import { type ComponentChildren, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { RefusedError } from '../../src/api/refused';
import { ListeningNow, NowPlayingCard } from '../../src/components/now-playing';
import { OutboxService } from '../../src/components/outbox-service';
import { type RefreshLane, waitAfter } from '../../src/components/refresh-lane';
import { useOutboxOps } from '../../src/components/use-outbox';
import { usePolledRead } from '../../src/components/use-refresh';
import SettingsImports from '../../src/routes/settings-imports';
import SettingsLinks from '../../src/routes/settings-links';
import { AppStateContext, createAppState } from '../../src/state/store';
import { signIn, stubServer, watchReturns } from '../cookie-session';
import { SESSION } from '../routes/support';

declare const setImmediate: (run: (value?: unknown) => void) => void;
/** Real turns of the event loop: the clock below stands still meanwhile. */
const turns = async () => {
  for (let turn = 0; turn < 6; turn++) await new Promise((resolve) => setImmediate(resolve));
};
/** Lets `seconds` pass, with whatever they start finished on the way. */
async function pass(seconds: number) {
  await settle(() => {});
  for (let step = 0; step < seconds * 2; step++) await settle(() => vi.advanceTimersByTime(500));
}
/** Runs `start`, its effects and what those started. */
async function settle(start: () => void) {
  await act(async () => {
    start();
    await turns();
  });
  await turns();
}
function show(visible: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: !visible });
  document.dispatchEvent(new Event('visibilitychange'));
}
/** Starts the clock at 0 and says how many seconds have passed since. */
function startClock() {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  const start = Date.now();
  return () => (Date.now() - start) / 1000;
}
const busy = (retryAfterSeconds: number | null, status = 429) =>
  new RefusedError('Read', status, 'rate_limited', retryAfterSeconds);

afterEach(() => {
  vi.useRealTimers();
  delete (document as { hidden?: boolean }).hidden;
  sessionStorage.clear();
});

/** A screen that polls every 30 s. `answers` settle its reads in turn, and every later one succeeds. */
async function poller(...answers: Promise<unknown>[]) {
  stubServer((input) => {
    throw new Error(`unexpected request ${String(input)}`);
  });
  await signIn(null);
  watchReturns();
  const now = startClock();
  const reads: number[] = [];
  let lane!: RefreshLane;
  function Probe() {
    lane = usePolledRead(
      async () => {
        const answer = answers[reads.length];
        reads.push(now());
        return waitAfter(await answer);
      },
      30_000,
      [],
    );
    return null;
  }
  const root = document.createElement('div');
  await settle(() => render(<Probe />, root));
  const unmount = () => act(() => render(null, root));
  return { reads, lane, unmount };
}

it.each([
  ['a 429 with Retry-After: 29', busy(29), [0, 29, 59]],
  ['a 503 with Retry-After: 1', busy(1, 503), [0, 1, 31, 61]],
  ['a 429 without the header', busy(null), [0, 60]],
  ['a failure that is no refusal', busy(29, 500), [0, 30, 60]],
])('reads on after %s at the time it gives, then in its normal rhythm', async (_name, answer, expected) => {
  const h = await poller(Promise.resolve(answer));
  await pass(62);
  expect(h.reads).toEqual(expected);
  await h.unmount();
});

it('starts no second read during a slow one, and obeys its late 429', async () => {
  const slow = Promise.withResolvers<unknown>();
  const h = await poller(slow.promise);
  await pass(35);
  expect(h.reads).toEqual([0]);
  slow.resolve(busy(29));
  await pass(60);
  expect(h.reads).toEqual([0, 64, 94]);
  await h.unmount();
});

it('sends nothing early when the tab is hidden and shown during the wait', async () => {
  const h = await poller(Promise.resolve(busy(29)));
  await pass(10);
  show(false);
  await pass(5);
  show(true);
  await pass(45);
  expect(h.reads).toEqual([0, 29, 59]);
  await h.unmount();
});

it('waits for the return when the wait ends in a hidden tab', async () => {
  const h = await poller(Promise.resolve(busy(29)));
  await pass(10);
  show(false);
  await pass(30);
  expect(h.reads).toEqual([0]);
  show(true);
  await pass(31);
  expect(h.reads).toEqual([0, 40, 70]);
  await h.unmount();
});

it('obeys a 429 to a read from before the return, whose answer no longer counts', async () => {
  const slow = Promise.withResolvers<unknown>();
  const h = await poller(slow.promise);
  await pass(5);
  show(false);
  show(true);
  await pass(5);
  slow.resolve(busy(29));
  await pass(60);
  expect(h.reads).toEqual([0, 39, 69]);
  await h.unmount();
});

it('reads at once for a person, and still keeps its own reads back', async () => {
  const h = await poller(Promise.resolve(busy(29)), Promise.resolve(busy(1)));
  await pass(10);
  await act(() => void h.lane.next());
  expect(h.reads).toEqual([0, 10]);
  await pass(50);
  expect(h.reads).toEqual([0, 10, 29, 59]);
  await h.unmount();
});

it.each(['before', 'after'])('sends nothing once its screen has gone %s the 429', async (when) => {
  const slow = Promise.withResolvers<unknown>();
  const h = await poller(slow.promise);
  if (when === 'before') await h.unmount();
  slow.resolve(busy(29));
  await pass(1);
  if (when === 'after') await h.unmount();
  await pass(90);
  expect(h.reads).toEqual([0]);
});

const at = '2026-01-15T12:00:00Z';
const job = {
  id: 'job-1',
  source: 'lastfm_api',
  remoteUser: 'alice',
  state: 'fetching',
  fetched: 1,
  staged: 1,
  duplicates: 0,
  invalid: 0,
  written: 0,
  failed: 0,
  etaSeconds: null,
  error: null,
  createdAt: at,
  updatedAt: at,
};
const row = {
  id: 'op-1',
  did: SESSION.did,
  kind: 'scrobble_create',
  uri: `at://${SESSION.did}/com.example.atmusic.scrobble/r01`,
  state: 'queued',
  seq: 1,
  dueAt: 1,
  attempts: 0,
  notified: true,
  polls: 0,
  createdAt: 1,
  updatedAt: 1,
};
const operation = (state: string) => ({
  id: 'op-1',
  kind: 'scrobble.create',
  origin: 'web',
  state,
  attempts: 0,
  ...(state === 'succeeded' ? { uri: row.uri } : {}),
  createdAt: at,
  updatedAt: at,
});
const api = new ApiClient();
const operationPath = '/api/v1/operations/op-1';
function Outbox({ outbox }: { outbox: OutboxService }) {
  return <output>{useOutboxOps(outbox)?.map((op) => op.state) ?? 'loading'}</output>;
}
const openOutbox = () => {
  sessionStorage.setItem(`atmusic:server-operations:${SESSION.did}`, JSON.stringify([row]));
  return new OutboxService(SESSION, 'com.example.atmusic');
};
const outbox = () => <Outbox outbox={openOutbox()} />;
const rateLimited = () =>
  Response.json(
    { error: { code: 'rate_limited', message: 'slow down', requestId: '00000000-0000-4000-8000-000000000001' } },
    { status: 429, headers: { 'retry-after': '29' } },
  );

it.each<[string, () => ComponentChildren, string, object, number, Record<string, object>]>([
  [
    'the now-playing card',
    () => <NowPlayingCard api={api} did={SESSION.did} owner />,
    `/api/v1/users/${SESSION.did}/now-playing`,
    { nowPlaying: null, serverTime: at },
    30,
    {},
  ],
  [
    'the listening rail',
    () => <ListeningNow api={api} viewer={SESSION.did} />,
    '/api/v1/feed/now-playing',
    { items: [], serverTime: at },
    30,
    {},
  ],
  ['the connected services', () => <SettingsLinks />, '/api/v1/links', { items: [] }, 30, {}],
  ['the imports', () => <SettingsImports />, '/api/v1/imports', { items: [job] }, 2.5, {}],
  ['the outbox', outbox, operationPath, operation('queued'), 2, {}],
  [
    'a record status of the outbox',
    outbox,
    '/api/v1/records/status',
    { uri: row.uri, state: 'pending' },
    2,
    { [operationPath]: operation('succeeded') },
  ],
])('keeps %s back for the Retry-After of the server', async (_name, screen, path, body, every, others) => {
  const reads: number[] = [];
  let now = () => 0;
  stubServer((input) => {
    const { pathname } = new URL(String(input), 'https://music.test');
    if (others[pathname]) return Response.json(others[pathname]);
    if (pathname !== path) throw new Error(`unexpected request ${pathname}`);
    reads.push(now());
    if (reads.length > 1) return Response.json(body);
    return rateLimited();
  });
  const state = createAppState();
  await signIn(SESSION, state);
  now = startClock();
  const root = document.createElement('div');
  await settle(() => render(<AppStateContext.Provider value={state}>{screen()}</AppStateContext.Provider>, root));
  await pass(29 + every);
  expect(reads).toEqual([0, 29, 29 + every]);
  await act(() => render(null, root));
});

it('shows the local rows at once on another screen, while the outbox still waits', async () => {
  const reads: number[] = [];
  let now = () => 0;
  stubServer(() => {
    reads.push(now());
    return reads.length > 1 ? Response.json(operation('queued')) : rateLimited();
  });
  await signIn(SESSION);
  now = startClock();
  const service = openOutbox();
  const root = document.createElement('div');
  await settle(() => render(<Outbox outbox={service} />, root));
  await pass(5);
  await settle(() => render(null, root));
  await settle(() => render(<Outbox outbox={service} />, root));
  expect(root.textContent).toBe('queued');
  await pass(26);
  expect(reads).toEqual([0, 29, 31]);
  await act(() => render(null, root));
});
