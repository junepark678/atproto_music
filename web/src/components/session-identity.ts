// The shell shows the signed-in DID and, once known, its verified handle
// (state.handle). The AppView's profile carries the handle only after the
// bidirectional check (Profile.handle is null otherwise), so the screens ask
// for the session DID's profile once per session and record a verified
// handle. A profile that is not indexed yet (404) leaves the DID alone shown.

import type { Profile } from '@atmusic/core/api-types';
import { useEffect } from 'preact/hooks';
import type { Session } from '../session/client';
import { type AppState, useAppState } from '../state/store';

const asked = new WeakMap<AppState, Session>();

let lastRequest = 0;
const recordedRequest = new WeakMap<AppState, number>();

/**
 * Call when a profile request starts; pass its response to the returned
 * function, which records the session DID's verified handle. It ignores a
 * response to a request that began in an earlier session, or that a later
 * request has already answered.
 */
export function handleRecorder(state: AppState): (profile: Profile) => void {
  const session = state.session.value;
  const request = ++lastRequest;
  return ({ did, handle }) => {
    if (session === null || state.session.value !== session || session.did !== did) return;
    if (request < (recordedRequest.get(state) ?? 0)) return;
    recordedRequest.set(state, request);
    state.handle.value = handle;
  };
}

export function useSessionHandle(): void {
  const state = useAppState();
  const session = state.session.value;
  useEffect(() => {
    if (session === null || asked.get(state) === session) return;
    asked.set(state, session);
    state.api.profile(session.did).then(handleRecorder(state), () => undefined);
  }, [state, session]);
}
