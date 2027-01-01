// Hooks that connect a screen to the signed-in DID's outbox.
//
// `useOutbox()` yields the OutboxService once the session is signed in and the
// deployment can publish (meta advertises `publication` with an owned prefix);
// otherwise the write UI stays hidden. `useOutboxOps()` keeps the DID's rows
// current from local notifications. While visible, it also polls the server
// until no operations are live.

import { useEffect, useRef, useState } from 'preact/hooks';
import type { OutboxOperation } from '../outbox/overlay';
import { useAppState } from '../state/store';
import type { OutboxService } from './outbox-service';
import { useServices } from './services';
import { useCatchUp } from './use-refresh';

export type OutboxState =
  | { readonly status: 'anonymous' }
  | { readonly status: 'unavailable' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly outbox: OutboxService }
  | { readonly status: 'error'; readonly error: unknown };

export function useOutbox(): OutboxState {
  const state = useAppState();
  const services = useServices();
  const session = state.session.value;
  const canPublish = state.canPublish.value;
  const prefix = state.meta.value?.lexiconPrefix ?? null;
  const [result, setResult] = useState<OutboxState>({ status: 'loading' });

  useEffect(() => {
    if (session === null || session.status !== 'active' || !canPublish || prefix === null) return;
    let live = true;
    setResult({ status: 'loading' });
    services.outbox({ session, prefix, api: state.api }).then(
      (outbox) => {
        if (live) setResult({ status: 'ready', outbox });
      },
      (error: unknown) => {
        if (live) setResult({ status: 'error', error });
      },
    );
    return () => {
      live = false;
    };
  }, [session, canPublish, prefix, services, state]);

  if (session === null || session.status !== 'active') return { status: 'anonymous' };
  if (!canPublish || prefix === null) return { status: 'unavailable' };
  if (result.status === 'ready' && result.outbox.session !== session) return { status: 'loading' };
  return result;
}

/** Re-read interval while an operation is still moving. */
export const OUTBOX_REFRESH_MS = 2_000;

/** True while some row can still change state (not indexed, not failed, not stopped). */
export function anyLive(ops: readonly OutboxOperation[]): boolean {
  return ops.some((op) => op.state !== 'indexed' && op.state !== 'failed' && op.dueAt !== null);
}

/**
 * The outbox rows of the signed-in DID (null until first read, and while no
 * outbox is ready). `live` decides whether the ticker keeps re-reading.
 */
export function useOutboxOps(
  outbox: OutboxService | null,
  live: (ops: readonly OutboxOperation[]) => boolean = anyLive,
): OutboxOperation[] | null {
  const services = useServices();
  const [ops, setOps] = useState<OutboxOperation[] | null>(null);
  const liveRef = useRef(live);
  liveRef.current = live;
  const catchUp = useRef(() => {});

  useEffect(() => {
    setOps(null);
    if (outbox === null) return;
    let active = true;
    let generation = 0;
    let rows: readonly OutboxOperation[] = [];
    let waiting = false;
    let stopTicker: (() => void) | null = null;
    const pause = () => {
      stopTicker?.();
      stopTicker = null;
    };
    /** The ticker runs while the tab is in sight and a row is live. */
    const syncTicker = () => {
      if (document.hidden || !liveRef.current(rows)) pause();
      else stopTicker ??= services.ticker.every(OUTBOX_REFRESH_MS, () => refresh());
    };
    const showLocal = async () => {
      if (!active) return;
      const mine = ++generation;
      const listed = await outbox.list();
      if (!active || mine !== generation) return;
      rows = listed;
      setOps(listed);
      syncTicker();
    };
    // A failed refresh keeps the last locally available rows. Only one
    // showLocal waits at a time: changed rows announce themselves.
    const refresh = (returned = false) => {
      const refreshed = outbox.refresh(returned);
      if (waiting) return;
      waiting = true;
      refreshed
        .catch(() => undefined)
        .then(() => {
          waiting = false;
          return showLocal();
        })
        .catch(() => undefined);
    };
    catchUp.current = () => refresh(true);
    const unsubscribe = outbox.subscribe(
      () => void showLocal().catch(() => undefined),
      () => {
        // The rhythm counts from the start of each refresh.
        pause();
        syncTicker();
      },
    );
    document.addEventListener('visibilitychange', syncTicker);
    // No refresh ends soon in these two cases, and the local rows are there.
    if (document.hidden || outbox.paused) void showLocal().catch(() => undefined);
    if (!document.hidden) refresh();
    return () => {
      active = false;
      unsubscribe();
      catchUp.current = () => {};
      document.removeEventListener('visibilitychange', syncTicker);
      pause();
    };
  }, [outbox, services]);
  useCatchUp(() => catchUp.current());

  return ops;
}
