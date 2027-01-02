// The shell shows the signed-in account's verified handle (state.handle) once
// known, and "your account" until then; it never shows the DID. The session
// carries the handle verified at sign-in; the AppView's profile carries the
// current one only after the bidirectional check (Profile.handle is null
// otherwise), so the screens ask for the session DID's profile once per session
// and record the handle. A profile that is not indexed yet (404), as right
// after the first sign-in, leaves the session's handle.

import type { Did, Handle, Profile } from '@atmusic/core/api-types';
import { type Signal, signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import type { Session } from '../session/client';
import { type AppState, useAppState } from '../state/store';
import { sessionGuard, useSessionScope } from './session-scope';

const asked = new WeakMap<AppState, Session>();

type Handles = ReadonlyMap<Did, { request: number; handle: Handle | null; isCurrent: () => boolean }>;

let lastRequest = 0;
const newestHandles = new WeakMap<AppState, Signal<Handles>>();

function handlesOf(state: AppState): Signal<Handles> {
  let handles = newestHandles.get(state);
  if (handles === undefined) {
    handles = signal<Handles>(new Map());
    newestHandles.set(state, handles);
  }
  return handles;
}

/**
 * Call when a profile request starts; pass its response to the returned
 * function, which records the DID's verified handle, and the shell's when the
 * session asked for its own profile. It ignores a response that a later
 * request has already answered, and the signed-in account's own profile when
 * an earlier session asked for it.
 */
export function handleRecorder(state: AppState): (profile: Profile) => void {
  const asker = state.session.peek()?.did;
  const isCurrent = sessionGuard(state);
  const request = ++lastRequest;
  return ({ did, handle }) => {
    if (asker === did && !isCurrent() && state.session.peek()?.did === did) return;
    const handles = handlesOf(state);
    if (request < (handles.peek().get(did)?.request ?? 0)) return;
    handles.value = new Map(handles.peek()).set(did, { request, handle, isCurrent });
    if (asker === did && isCurrent()) state.handle.value = handle;
  };
}

/**
 * The newest recorded handle of `did`; undefined while no response has been
 * recorded. The signed-in account's own must come from its current session.
 */
export function useNewestHandle(did: Did): Handle | null | undefined {
  const own = useSessionScope()?.did === did;
  const newest = handlesOf(useAppState()).value.get(did);
  return own && !newest?.isCurrent() ? undefined : newest?.handle;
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
