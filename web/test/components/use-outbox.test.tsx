import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, it, vi } from 'vitest';
import type { OutboxService } from '../../src/components/outbox-service';
import { type ScreenServices, ServicesProvider } from '../../src/components/services';
import { useOutboxOps } from '../../src/components/use-outbox';
import type { OutboxOperation } from '../../src/outbox/overlay';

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

it('keeps hidden local outbox updates local, catches up on visibility, and cleans up', async () => {
  let hidden = true;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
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
