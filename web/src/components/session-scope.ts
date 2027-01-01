// Which session a request, a secret or a pending action belongs to.
//
// SessionClient publishes a new Session object on every read of the cookie
// session, so object identity does not say whether the session changed. The
// server derives csrfToken from the session cookie alone: it stays the same
// while one session is read again or renewed, and differs after any new
// sign-in. A scope therefore lasts while the DID and csrfToken stay the same.
// Any publication in between (signed out, another account) ends it for good,
// even if the same session is published again later.
//
// Screens render their per-session part with `key={scope.id}`, which drops all
// of its state when the scope ends, and check `sessionGuard` before acting on
// a response.

import { type Signal, signal } from '@preact/signals';
import { type AppState, useAppState } from '../state/store';

export interface SessionScope {
  readonly id: number;
  readonly did: string;
  readonly csrfToken: string;
}

let lastId = 0;
const scopes = new WeakMap<AppState, Signal<SessionScope | null>>();

function scopeOf(state: AppState): Signal<SessionScope | null> {
  const existing = scopes.get(state);
  if (existing !== undefined) return existing;
  const scope = signal<SessionScope | null>(null);
  // A subscription sees every publication; a render can miss one that is replaced at once.
  state.session.subscribe((session) => {
    const current = scope.peek();
    if (session !== null && current?.did === session.did && current.csrfToken === session.csrfToken) return;
    scope.value = session && { id: ++lastId, did: session.did, csrfToken: session.csrfToken };
  });
  scopes.set(state, scope);
  return scope;
}

/** The current session's scope, or null when signed out. */
export function useSessionScope(): SessionScope | null {
  return scopeOf(useAppState()).value;
}

/** Call when work starts; the returned function tells whether that session is still the current one. */
export function sessionGuard(state: AppState): () => boolean {
  const scope = scopeOf(state);
  const started = scope.peek();
  return () => scope.peek() === started;
}
