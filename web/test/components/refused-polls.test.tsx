// A polled read that is refused (429 or 503) waits for its Retry-After.
import { type ComponentChildren, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { RefusedError } from '../../src/api/refused';
import { ListeningNow, NowPlayingCard } from '../../src/components/now-playing';
import { OutboxService } from '../../src/components/outbox-service';
import { notBefore, type RefreshLane } from '../../src/components/refresh-lane';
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
/** A refusal that arrives when it is called. */
const busy =
  (retryAfterSeconds: number | null, status = 429) =>
  () =>
    new RefusedError('Read', status, 'rate_limited', retryAfterSeconds);

afterEach(() => {
  vi.useRealTimers();
  delete (document as { hidden?: boolean }).hidden;
  sessionStorage.clear();
});

/** A screen that polls every 30 s. `answers` settle its reads in turn, and every later one succeeds. */
async function poller(...answers: (() => unknown)[]) {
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
        return notBefore(await answer?.());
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
  const h = await poller(answer);
  await pass(62);
  expect(h.reads).toEqual(expected);
  await h.unmount();
});

it('starts no second read during a slow one, and obeys its late 429', async () => {
  const slow = Promise.withResolvers<unknown>();
  const h = await poller(() => slow.promise);
  await pass(35);
  expect(h.reads).toEqual([0]);
  slow.resolve(busy(29)());
  await pass(60);
  expect(h.reads).toEqual([0, 64, 94]);
  await h.unmount();
});

it('sends nothing early when the tab is hidden and shown during the wait', async () => {
  const h = await poller(busy(29));
  await pass(10);
  show(false);
  await pass(5);
  show(true);
  await pass(45);
  expect(h.reads).toEqual([0, 29, 59]);
  await h.unmount();
});

it('waits for the return when the wait ends in a hidden tab', async () => {
  const h = await poller(busy(29));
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
  const h = await poller(() => slow.promise);
  await pass(5);
  show(false);
  show(true);
  await pass(5);
  slow.resolve(busy(29)());
  await pass(60);
  expect(h.reads).toEqual([0, 39, 69]);
  await h.unmount();
});

it('reads at once for a person, and still keeps its own reads back', async () => {
  const h = await poller(busy(29), busy(1));
  await pass(10);
  await act(() => void h.lane.next());
  expect(h.reads).toEqual([0, 10]);
  await pass(50);
  expect(h.reads).toEqual([0, 10, 29, 59]);
  await h.unmount();
});

it.each(['before', 'after'])('sends nothing once its screen has gone %s the 429', async (when) => {
  const slow = Promise.withResolvers<unknown>();
  const h = await poller(() => slow.promise);
  if (when === 'before') await h.unmount();
  slow.resolve(busy(29)());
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
const openOutbox = (...rows: object[]) => {
  sessionStorage.setItem(`atmusic:server-operations:${SESSION.did}`, JSON.stringify(rows.length === 0 ? [row] : rows));
  return new OutboxService(SESSION, 'com.example.atmusic');
};
const outbox = () => <Outbox outbox={openOutbox()} />;
const refusalBody = JSON.stringify({
  error: { code: 'rate_limited', message: 'slow down', requestId: '00000000-0000-4000-8000-000000000001' },
});
const rateLimited = (retryAfter = 29, body: BodyInit = refusalBody) =>
  new Response(body, {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': String(retryAfter) },
  });
/** A body that ends, or breaks off, when the test says so. */
function slowBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started;
    },
  });
  return {
    stream,
    end: () => {
      controller.enqueue(new TextEncoder().encode(refusalBody));
      controller.close();
    },
    breakOff: () => controller.error(new TypeError('connection lost')),
  };
}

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

/** Mounts `screen` for the signed-in account at 0 s, with `answer` for the nth request to each path. */
async function open(
  screen: () => ComponentChildren,
  answer: (path: string, nth: number) => Response | Promise<Response>,
) {
  const sent: Record<string, number[]> = {};
  let now = () => 0;
  stubServer((input) => {
    const { pathname } = new URL(String(input), 'https://music.test');
    sent[pathname] ??= [];
    return answer(pathname, sent[pathname].push(now()));
  });
  const state = createAppState();
  await signIn(SESSION, state);
  watchReturns();
  now = startClock();
  const root = document.createElement('div');
  const draw = (content: ComponentChildren) =>
    settle(() => render(<AppStateContext.Provider value={state}>{content}</AppStateContext.Provider>, root));
  await draw(screen());
  return { sent, root, draw, unmount: () => settle(() => render(null, root)) };
}

it('still makes the planned retry after a person’s own read has failed for another reason', async () => {
  const h = await open(
    () => <SettingsImports />,
    (_path, nth) => {
      if (nth === 1) return rateLimited();
      if (nth === 2) throw new TypeError('connection lost');
      return Response.json({ items: [] });
    },
  );
  await pass(10);
  await settle(() => [...h.root.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!.click());
  await pass(90);
  expect(h.sent['/api/v1/imports']).toEqual([0, 10, 29]);
  expect(h.root.textContent).toContain('No imports yet.');
  await h.unmount();
});

it('goes on in the rhythm of the outbox from the retry, though no row has changed', async () => {
  const h = await open(outbox, (_path, nth) => (nth === 1 ? rateLimited(1) : Response.json(operation('queued'))));
  await pass(6);
  expect(h.sent[operationPath]).toEqual([0, 1, 3, 5]);
  await h.unmount();
});

it('goes on in the rhythm of the outbox from the retry on a screen opened shortly before it', async () => {
  const service = openOutbox();
  const h = await open(
    () => <Outbox outbox={service} />,
    (_path, nth) => (nth === 1 ? rateLimited() : Response.json(operation('queued'))),
  );
  await pass(5);
  await h.unmount();
  await pass(23);
  await h.draw(<Outbox outbox={service} />);
  await pass(6);
  expect(h.sent[operationPath]).toEqual([0, 29, 31, 33]);
  await h.unmount();
});

it.each(['breaks off', 'breaks off after 10 s', 'ends after 10 s'])(
  'keeps to the Retry-After of a refusal whose body %s, from when its headers came',
  async (end) => {
    const body = slowBody();
    const path = `/api/v1/users/${SESSION.did}/now-playing`;
    const h = await open(
      () => <NowPlayingCard api={api} did={SESSION.did} owner />,
      (_path, nth) => (nth === 1 ? rateLimited(45, body.stream) : Response.json({ nowPlaying: null, serverTime: at })),
    );
    if (end !== 'breaks off') await pass(10);
    if (end === 'ends after 10 s') body.end();
    else body.breakOff();
    await pass(76);
    expect(h.sent[path]!.slice(0, 3)).toEqual([0, 45, 75]);
    await h.unmount();
  },
);

it('counts the wait of an account read from the headers too', async () => {
  const body = slowBody();
  const h = await open(
    () => <SettingsLinks />,
    (_path, nth) => (nth === 1 ? rateLimited(29, body.stream) : Response.json({ items: [] })),
  );
  await pass(10);
  body.end();
  await pass(20);
  expect(h.sent['/api/v1/links']).toEqual([0, 29]);
  await h.unmount();
});

const secondRow = { ...row, id: 'op-2', seq: 2, uri: `${row.uri}-2` };
const secondPath = '/api/v1/operations/op-2';

it('counts the wait of an outbox row from its refusal, not from the end of the slowest request', async () => {
  const slow = Promise.withResolvers<Response>();
  const service = openOutbox(row, secondRow);
  const second = () => Response.json({ ...operation('queued'), id: 'op-2' });
  const h = await open(
    () => <Outbox outbox={service} />,
    (path, nth) => {
      if (path === secondPath) return nth === 1 ? slow.promise : second();
      return nth === 1 ? rateLimited() : Response.json(operation('queued'));
    },
  );
  await pass(10);
  slow.resolve(second());
  await pass(20);
  expect(h.sent).toEqual({ [operationPath]: [0, 29], [secondPath]: [0, 29] });
  await h.unmount();
});

it('starts no request for another outbox row once the headers of a refusal are there', async () => {
  const body = slowBody();
  const slow = Promise.withResolvers<Response>();
  const service = openOutbox(row, secondRow);
  const h = await open(
    () => <Outbox outbox={service} />,
    (path, nth) => {
      if (path === secondPath) return nth === 1 ? slow.promise : Response.json({ ...operation('queued'), id: 'op-2' });
      if (path === operationPath) return nth === 1 ? rateLimited(29, body.stream) : Response.json(operation('queued'));
      throw new Error(`unexpected request ${path}`);
    },
  );
  await pass(1);
  slow.resolve(Response.json({ ...operation('succeeded'), id: 'op-2' }));
  await pass(1);
  body.end();
  await pass(28);
  expect(h.sent).toEqual({ [operationPath]: [0, 29], [secondPath]: [0, 29] });
  await h.unmount();
});

it('counts a screen that joined a read which is then refused', async () => {
  const slow = Promise.withResolvers<Response>();
  const service = openOutbox();
  const h = await open(
    () => <Outbox outbox={service} />,
    (_path, nth) => (nth === 1 ? slow.promise : Response.json(operation('queued'))),
  );
  await h.unmount();
  await h.draw(<Outbox outbox={service} />);
  await pass(1);
  slow.resolve(rateLimited(1));
  await pass(4);
  expect(h.sent[operationPath]).toEqual([0, 2, 4]);
  await h.unmount();
});

/** An open outbox whose first read is refused for `seconds`, and whose second is answered by the test. */
async function refusedOutbox(seconds: number) {
  const retry = Promise.withResolvers<Response>();
  const service = openOutbox();
  const list = vi.spyOn(service, 'list');
  const h = await open(
    () => <Outbox outbox={service} />,
    (path, nth) => {
      if (path !== operationPath) return Response.json({ uri: row.uri, state: 'indexed' });
      if (nth === 1) return rateLimited(seconds);
      return nth === 2 ? retry.promise : Response.json(operation('queued'));
    },
  );
  return {
    ...h,
    list,
    reads: () => h.sent[operationPath],
    answer: (state: string) => retry.resolve(Response.json(operation(state))),
  };
}

it('counts the rhythm of the outbox from the start of a slow retry, after a return during the wait', async () => {
  const h = await refusedOutbox(29);
  await pass(10);
  show(false);
  await pass(5);
  show(true);
  await pass(15);
  h.answer('queued');
  await pass(4);
  expect(h.reads()).toEqual([0, 29, 31, 33]);
  await h.unmount();
});

it('counts the rhythm of the outbox from the read on return, when the wait ended in a hidden tab', async () => {
  const h = await refusedOutbox(29);
  await pass(10);
  show(false);
  await pass(30);
  expect(h.reads()).toEqual([0]);
  show(true);
  await pass(1);
  h.answer('queued');
  await pass(4);
  expect(h.reads()).toEqual([0, 40, 42, 44]);
  await h.unmount();
});

it('reads the outbox once more after a retry that was out on the return, and counts from there', async () => {
  const h = await refusedOutbox(29);
  await pass(10);
  show(false);
  await pass(5);
  show(true);
  await pass(14.5);
  show(false);
  await pass(1);
  show(true);
  await pass(1.5);
  h.answer('queued');
  await pass(5);
  expect(h.reads()).toEqual([0, 29, 32, 34, 36]);
  await h.unmount();
});

it('stops the rhythm of the outbox when the retry leaves no live row', async () => {
  const h = await refusedOutbox(29);
  await pass(10);
  show(false);
  await pass(5);
  show(true);
  await pass(15);
  h.answer('succeeded');
  await pass(0);
  expect(h.root.textContent).toBe('indexed');
  expect(vi.getTimerCount()).toBe(0);
  await pass(10);
  expect(h.reads()).toEqual([0, 29]);
  await h.unmount();
});

it('shows the local rows once per answer, however often the outbox ticks during the wait', async () => {
  const h = await refusedOutbox(60);
  await pass(60);
  h.answer('queued');
  await pass(0);
  expect(h.reads()).toEqual([0, 60]);
  expect(h.list).toHaveBeenCalledTimes(2);
  await h.unmount();
});

it('keeps one continuation while a request hangs, also across returns', async () => {
  const h = await refusedOutbox(1);
  await pass(1);
  expect(h.reads()).toEqual([0, 1]);
  const before = h.list.mock.calls.length;
  await pass(60);
  for (let times = 0; times < 5; times++) {
    show(false);
    await pass(1);
    show(true);
    await pass(1);
  }
  expect(h.list.mock.calls.length).toBe(before);
  h.answer('queued');
  await pass(0);
  expect(h.list.mock.calls.length - before).toBeLessThanOrEqual(2);
  expect(h.reads()).toEqual([0, 1, 71]);
  await h.unmount();
});
