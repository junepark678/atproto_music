import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { OutboxService } from '../../src/components/outbox-service';
import { type ScreenServices, ServicesProvider } from '../../src/components/services';
import { useOutboxOps } from '../../src/components/use-outbox';
import type { OutboxOperation } from '../../src/outbox/overlay';
import type { Session } from '../../src/session/client';
import { signIn, stubServer, watchReturns } from '../cookie-session';

const pending: OutboxOperation = {
  id: 'op-1',
  did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
  kind: 'scrobble_create',
  uri: 'at://x',
  state: 'queued',
  seq: 1,
  dueAt: Date.now() + 2_000,
  attempts: 1,
  notified: true,
  polls: 0,
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

const session: Session = {
  did: pending.did as Session['did'],
  handle: 'alice.test',
  username: 'alice',
  csrfToken: 'csrf',
  status: 'active',
  expiresAt: '2026-12-01T00:00:00Z',
};
const uri = `at://${session.did}/com.example.atmusic.scrobble/r01`;
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));

/** A real outbox with one queued row, a ticker driven by the test, and every server read held until answered. */
async function harness() {
  let hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  sessionStorage.setItem(`atmusic:server-operations:${session.did}`, JSON.stringify([pending]));
  const reads: { path: string; hidden: boolean; answer: (body: object) => void }[] = [];
  stubServer((input: RequestInfo | URL) => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    reads.push({
      path: new URL(String(input), 'https://music.test').pathname,
      hidden,
      answer: (body) => resolve(Response.json(body)),
    });
    return promise;
  });
  const tickers = new Set<() => void>();
  const services = {
    ticker: {
      every: (_ms: number, tick: () => void) => {
        tickers.add(tick);
        return () => tickers.delete(tick);
      },
    },
  } as unknown as ScreenServices;
  await signIn(session);
  watchReturns();
  const outbox = new OutboxService(session, 'com.example.atmusic');
  function Probe() {
    const ops = useOutboxOps(outbox);
    return <output>{ops?.map((op) => op.state).join() ?? 'loading'}</output>;
  }
  return {
    reads,
    tickers,
    operation: (state: 'queued' | 'succeeded') => ({
      id: 'op-1',
      kind: 'scrobble.create',
      origin: 'web',
      state,
      attempts: 1,
      ...(state === 'succeeded' ? { uri } : {}),
      createdAt: '2026-01-15T12:00:00Z',
      updatedAt: '2026-01-15T12:00:00Z',
    }),
    mount() {
      const root = document.createElement('div');
      render(
        <ServicesProvider value={services}>
          <Probe />
        </ServicesProvider>,
        root,
      );
      return root;
    },
    show(visible: boolean) {
      hidden = !visible;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    tick() {
      for (const tick of [...tickers]) tick();
    },
  };
}
const operationPath = '/api/v1/operations/op-1';
const statusPath = '/api/v1/records/status';

afterEach(() => {
  delete (document as { hidden?: boolean }).hidden;
  sessionStorage.clear();
});

it('keeps hidden local outbox updates local, catches up on visibility, and cleans up', async () => {
  let hidden = true;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  stubServer(() => new Response(null, { status: 404 }));
  await signIn(session);
  watchReturns();
  let notify!: () => void;
  let tick!: () => void;
  const refresh = vi.fn(async () => undefined);
  const list = vi.fn(async () => [pending]);
  const outbox = {
    subscribe(listener: () => void) {
      notify = listener;
      return () => {
        notify = () => undefined;
      };
    },
    refresh,
    list,
  } as unknown as OutboxService;
  const services = {
    ticker: {
      every: (_ms: number, callback: () => void) => {
        tick = callback;
        return vi.fn();
      },
    },
  } as unknown as ScreenServices;
  function Probe() {
    const ops = useOutboxOps(outbox);
    return <output>{ops?.length ?? 'loading'}</output>;
  }
  const root = document.createElement('div');
  render(
    <ServicesProvider value={services}>
      <Probe />
    </ServicesProvider>,
    root,
  );
  await vi.waitFor(() => expect(root.textContent).toBe('1'));
  expect(refresh).not.toHaveBeenCalled();
  notify();
  await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  expect(refresh).not.toHaveBeenCalled();

  hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(tick).toBeTypeOf('function'));
  await act(() => render(null, root));
  delete (document as { hidden?: boolean }).hidden;
});

it('never starts a ticker when the initial refresh finishes after unmount', async () => {
  const pendingRefresh = Promise.withResolvers<void>();
  const refresh = vi.fn(() => pendingRefresh.promise);
  const unsubscribe = vi.fn();
  const every = vi.fn(() => vi.fn());
  const outbox = {
    subscribe: () => unsubscribe,
    refresh,
    list: async () => [pending],
  } as unknown as OutboxService;
  function Probe() {
    useOutboxOps(outbox);
    return null;
  }
  const root = document.createElement('div');
  render(
    <ServicesProvider value={{ ticker: { every } } as unknown as ScreenServices}>
      <Probe />
    </ServicesProvider>,
    root,
  );
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  await act(() => render(null, root));
  expect(unsubscribe).toHaveBeenCalledOnce();
  pendingRefresh.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(every).not.toHaveBeenCalled();
});

it('ticks while active, stops when hidden, catches up once on return, and stops on a terminal state', async () => {
  const h = await harness();
  const root = h.mount();
  await settle();
  expect(h.reads.map((read) => read.path)).toEqual([operationPath]);
  h.reads[0]!.answer(h.operation('queued'));
  await settle();
  expect(root.textContent).toBe('queued');
  expect(h.tickers.size).toBe(1);

  h.tick();
  h.tick();
  await settle();
  expect(h.reads).toHaveLength(2);
  h.reads[1]!.answer(h.operation('queued'));
  await settle();

  h.show(false);
  expect(h.tickers.size).toBe(0);
  await settle();
  expect(h.reads).toHaveLength(2);

  h.show(true);
  await settle();
  expect(h.reads).toHaveLength(3);
  h.reads[2]!.answer(h.operation('succeeded'));
  await settle();
  expect(h.reads[3]?.path).toBe(statusPath);
  h.reads[3]!.answer({ uri, state: 'indexed' });
  await settle();
  expect(root.textContent).toBe('indexed');
  expect(h.tickers.size).toBe(0);
  expect(h.reads).toHaveLength(4);
  await act(() => render(null, root));
});

it('shares one operation read across a remount so an older answer cannot revert a confirmed row', async () => {
  const h = await harness();
  const first = h.mount();
  await settle();
  expect(h.reads).toHaveLength(1);
  await act(() => render(null, first));
  const second = h.mount();
  await settle();
  expect(h.reads).toHaveLength(1);

  h.reads[0]!.answer(h.operation('succeeded'));
  await settle();
  expect(h.reads.map((read) => read.path)).toEqual([operationPath, statusPath]);
  h.reads[1]!.answer({ uri, state: 'indexed' });
  await settle();
  expect(second.textContent).toBe('indexed');
  await act(() => render(null, second));
});

it('starts no record-status read after the tab hides during an operation read', async () => {
  const h = await harness();
  const root = h.mount();
  await settle();
  h.show(false);
  h.reads[0]!.answer(h.operation('succeeded'));
  await settle();
  expect(h.reads.map((read) => read.path)).toEqual([operationPath]);
  expect(root.textContent).toBe('published');
  expect(h.tickers.size).toBe(0);

  h.show(true);
  await settle();
  expect(h.reads.map((read) => read.path)).toEqual([operationPath, operationPath]);
  h.reads[1]!.answer(h.operation('succeeded'));
  await settle();
  h.reads[2]!.answer({ uri, state: 'indexed' });
  await settle();
  expect(root.textContent).toBe('indexed');
  await act(() => render(null, root));
});

it('reads once more after a read that was already in flight when the tab returned', async () => {
  const h = await harness();
  const root = h.mount();
  await settle();
  h.show(false);
  h.show(true);
  await settle();
  expect(h.reads).toHaveLength(1);
  h.reads[0]!.answer(h.operation('queued'));
  await settle();
  expect(h.reads).toHaveLength(2);
  h.reads[1]!.answer(h.operation('queued'));
  await settle();
  expect(h.reads).toHaveLength(2);
  await act(() => render(null, root));
});

it('drops a queued refresh with its last subscriber and keeps the read in flight for a remount', async () => {
  const h = await harness();
  const first = h.mount();
  await settle();
  h.show(false);
  h.show(true);
  await act(() => render(null, first));
  h.reads[0]!.answer(h.operation('queued'));
  await settle();
  expect(h.reads).toHaveLength(1);

  const second = h.mount();
  await settle();
  expect(h.reads).toHaveLength(2);
  h.show(false);
  h.show(true);
  await act(() => render(null, second));
  const third = h.mount();
  await settle();
  expect(h.reads).toHaveLength(2);
  h.reads[1]!.answer(h.operation('succeeded'));
  await settle();
  h.reads[2]!.answer({ uri, state: 'indexed' });
  await settle();
  expect(third.textContent).toBe('indexed');
  expect(h.reads).toHaveLength(3);
  await act(() => render(null, third));
});

const bob: Session = {
  ...session,
  did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb',
  handle: 'bob.test',
  username: 'bob',
  csrfToken: 'bob-csrf',
};
/** What the tab stores for the row, which a later sign-in to the account would show. */
const storedState = () =>
  (JSON.parse(sessionStorage.getItem(`atmusic:server-operations:${session.did}`)!) as OutboxOperation[])[0]?.state;

it.each([
  ['another account', bob],
  ['a later session of the same account', { ...session, csrfToken: 'second-session' }],
  ['a sign-out', null],
])('ignores an operation answer that arrives after %s', async (_name, next) => {
  const h = await harness();
  const root = h.mount();
  await settle();
  await signIn(next);
  h.reads[0]!.answer(h.operation('succeeded'));
  await settle();
  expect(h.reads.map((read) => read.path)).toEqual([operationPath]);
  expect(root.textContent).toBe('queued');
  expect(storedState()).toBe('queued');
  await act(() => render(null, root));
});

it.each([
  ['another account', bob],
  ['a later session of the same account', { ...session, csrfToken: 'second-session' }],
  ['a sign-out', null],
])('ignores a record-status answer that arrives after %s', async (_name, next) => {
  const h = await harness();
  const root = h.mount();
  await settle();
  h.reads[0]!.answer(h.operation('succeeded'));
  await settle();
  expect(h.reads.map((read) => read.path)).toEqual([operationPath, statusPath]);
  await signIn(next);
  h.reads[1]!.answer({ uri, state: 'indexed' });
  await settle();
  expect(root.textContent).not.toBe('indexed');
  expect(storedState()).not.toBe('indexed');
  await act(() => render(null, root));
});

it('catches up on focus alone, once the same session is confirmed', async () => {
  const h = await harness();
  const root = h.mount();
  await settle();
  h.reads[0]!.answer(h.operation('queued'));
  await settle();
  window.dispatchEvent(new Event('focus'));
  await settle();
  expect(h.reads.map((read) => read.path)).toEqual([operationPath, operationPath]);
  await act(() => render(null, root));
});

it.each(['operation', 'record-status'])(
  'starts no %s read while hidden, even when a session check from before is answered then',
  async (kind) => {
    const h = await harness();
    const check = Promise.withResolvers<Response>();
    const serve = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === '/api/v1/auth/session' ? check.promise : serve(input, init),
    );
    const root = h.mount();
    await settle();
    if (kind === 'operation') h.reads[0]!.answer(h.operation('queued'));
    await settle();
    h.show(true);
    if (kind === 'record-status') h.reads[0]!.answer(h.operation('succeeded'));
    await settle();
    h.show(false);
    check.resolve(Response.json(session));
    await settle();
    expect(h.reads.filter((read) => read.hidden)).toEqual([]);
    await act(() => render(null, root));
  },
);
