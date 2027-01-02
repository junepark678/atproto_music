// Hooks that keep what a screen has read up to date: while the tab is in
// sight, and once more when the user returns to it.

import { useEffect, useMemo, useRef } from 'preact/hooks';
import { sessionClient } from '../session/client';
import { RefreshLane } from './refresh-lane';

/**
 * Calls `catchUp` when reads may start again after a session check, and when
 * the client's epoch moved. It runs after the render that drops what belonged
 * to a replaced session, so only a screen that is still there hears of it.
 */
export function useCatchUp(catchUp: () => void): void {
  const client = sessionClient();
  const confirmed = client.confirmed.value;
  const epoch = client.epoch.value;
  const latest = useRef(catchUp);
  latest.current = catchUp;
  const mounted = useRef(false);
  useEffect(() => {
    if (mounted.current && confirmed) latest.current();
    mounted.current = true;
  }, [confirmed, epoch]);
}

/**
 * Reads at once, on every return, and `ms` after the latest read started while
 * the tab is in sight (never when null). Other `inputs` start over. The read
 * answers with its `notBefore`, also when its answer came too late to show.
 * `isLive` tells it whether the answer still has a place: not once the
 * client's epoch has moved, because the lane then reads again (see catchUp).
 */
export function usePolledRead(
  read: (isLive: () => boolean) => Promise<number | null>,
  ms: number | null,
  inputs: readonly unknown[],
): RefreshLane {
  const restartTimer = useRef(() => {});
  const polled = useMemo(() => {
    const live = { value: true };
    const { epoch } = sessionClient();
    const lane = new RefreshLane(() => {
      restartTimer.current();
      const asked = epoch.peek();
      return read(() => live.value && asked === epoch.peek());
    });
    return { live, lane };
  }, inputs);
  const { lane } = polled;
  useEffect(() => {
    void lane.next();
    return () => {
      polled.live.value = false;
      lane.cancel();
    };
  }, [polled]);
  useCatchUp(() => void lane.catchUp());
  useEffect(() => {
    if (ms === null) return;
    let timer: number | undefined;
    const sync = () => {
      window.clearInterval(timer);
      timer = document.hidden ? undefined : window.setInterval(() => void lane.poll(), ms);
    };
    sync();
    restartTimer.current = sync;
    document.addEventListener('visibilitychange', sync);
    return () => {
      restartTimer.current = () => {};
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [lane, ms]);
  return lane;
}
