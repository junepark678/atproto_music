// Minimal signals-based application state shared by the shell and the routes.
//
// One `AppState` per mounted app (tests create their own), handed down through
// `AppStateContext`. It holds only what several screens read: the API client,
// the current PDS session and its verified handle, and the server's meta.
// Screen-local state stays in the screens; outbox state lives in IndexedDB.

import type { Did, Handle, Meta } from '@atmusic/core/api-types';
import { computed, type ReadonlySignal, type Signal, signal } from '@preact/signals';
import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import { type ApiClient, type ApiFailure, createApiClient, isApiFailure } from '../api/client';
import type { Session, SessionChangeKind } from '../session/client';
import { detectedTimeZone, isTimeZone } from './time-zone';

export interface ScrobbleDraftValues {
  artist: string;
  track: string;
  album: string;
  /** Wall-clock text; it names a moment only together with `timeZone`. */
  listenedAt: string;
  /** The zone `listenedAt` was typed in. */
  timeZone: string;
  durationSeconds: string;
  recordingMbid: string;
}

export interface ScrobbleDraft {
  /** Drafts belong to the account that started them and never cross accounts. */
  did: string;
  /** Changes on each edit so an older in-flight write cannot clear a newer draft. */
  revision: number;
  values: ScrobbleDraftValues;
}

export interface AppState {
  readonly api: ApiClient;
  /** The signed-in cookie BFF session, or null when anonymous. */
  readonly session: Signal<Session | null>;
  /** Non-secret scrobble form values retained across same-tab reauthentication. */
  readonly scrobbleDraft: Signal<ScrobbleDraft | null>;
  /** The session DID's verified handle (from /api/v1/resolve or the profile), when known. */
  readonly handle: Signal<Handle | null>;
  /** True when the session expired or refresh failed and the user must sign in again. */
  readonly reauthRequired: Signal<boolean>;
  /** `GET /api/v1/meta`, once loaded. */
  readonly meta: Signal<Meta | null>;
  readonly metaError: Signal<ApiFailure | null>;
  /** Said once to a signed-out visitor, on the page at `path`. */
  readonly notice: Signal<{ path: string; text: string } | null>;
  readonly signedIn: ReadonlySignal<boolean>;
  /**
   * The write UI is offered only when the deployment publishes under an owned
   * prefix: meta advertises `publication` (A20) and names the prefix.
   */
  readonly canPublish: ReadonlySignal<boolean>;
}

const draftRevision = new WeakMap<AppState, number>();
const DRAFT_STORAGE_KEY = 'atmusic:scrobble-draft';

function readStoredDraft(): ScrobbleDraft | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_STORAGE_KEY);
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) {
      sessionStorage.removeItem(DRAFT_STORAGE_KEY);
      return null;
    }
    const draft = value as Partial<ScrobbleDraft>;
    const values = draft.values as Partial<ScrobbleDraftValues> | undefined;
    if (
      typeof draft.did !== 'string' ||
      typeof draft.revision !== 'number' ||
      !Number.isInteger(draft.revision) ||
      draft.revision < 1 ||
      values === undefined ||
      typeof values.artist !== 'string' ||
      typeof values.track !== 'string' ||
      typeof values.album !== 'string' ||
      typeof values.listenedAt !== 'string' ||
      typeof values.durationSeconds !== 'string' ||
      typeof values.recordingMbid !== 'string'
    ) {
      sessionStorage.removeItem(DRAFT_STORAGE_KEY);
      return null;
    }
    return {
      did: draft.did,
      revision: draft.revision,
      values: {
        artist: values.artist,
        track: values.track,
        album: values.album,
        listenedAt: values.listenedAt,
        // Drafts from before the zone could be chosen were typed in the browser's own.
        timeZone: isTimeZone(values.timeZone) ? values.timeZone : detectedTimeZone(),
        durationSeconds: values.durationSeconds,
        recordingMbid: values.recordingMbid,
      },
    };
  } catch {
    try {
      sessionStorage.removeItem(DRAFT_STORAGE_KEY);
    } catch {
      // Storage may be unavailable; ignore malformed persisted data.
    }
    return null;
  }
}

function writeStoredDraft(draft: ScrobbleDraft | null): void {
  try {
    if (draft === null) sessionStorage.removeItem(DRAFT_STORAGE_KEY);
    else sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // Draft persistence is best-effort; the in-memory form remains usable.
  }
}

/** Deletes the stored draft if it is this account's. A tab that knows no session has not loaded it. */
export function forgetStoredDraft(did: Did): void {
  if (readStoredDraft()?.did === did) writeStoredDraft(null);
}

export function createAppState(options: { api?: ApiClient } = {}): AppState {
  const session = signal<Session | null>(null);
  const meta = signal<Meta | null>(null);
  return {
    api: options.api ?? createApiClient(),
    session,
    scrobbleDraft: signal<ScrobbleDraft | null>(null),
    handle: signal<Handle | null>(null),
    reauthRequired: signal(false),
    meta,
    metaError: signal<ApiFailure | null>(null),
    notice: signal<{ path: string; text: string } | null>(null),
    signedIn: computed(() => session.value !== null),
    canPublish: computed(() => {
      const m = meta.value;
      return m !== null && m.lexiconPrefix !== null && m.capabilities.includes('publication');
    }),
  };
}

/** Loads meta into the state. A failure is kept in `metaError`, never thrown. */
export async function loadMeta(state: AppState, abort?: AbortSignal): Promise<void> {
  try {
    state.meta.value = await state.api.meta(abort ? { signal: abort } : undefined);
    state.metaError.value = null;
  } catch (error) {
    if (!isApiFailure(error)) throw error;
    state.metaError.value = error;
  }
}

/** Records the session; drafts survive anonymous/reauth states until logout or an identity change. */
export function setSession(
  state: AppState,
  session: Session | null,
  handle: Handle | null = null,
  options: { reauthRequired?: boolean; kind?: SessionChangeKind } = {},
): void {
  const reauthRequired = options.reauthRequired ?? false;
  const kind =
    options.kind ?? (session === null ? (reauthRequired ? 'reauth_required' : 'anonymous') : 'authenticated');
  let draft = state.scrobbleDraft.value;
  if (kind === 'signed_out') {
    state.scrobbleDraft.value = null;
    writeStoredDraft(null);
  }
  if (session !== null) {
    if (draft !== null && draft.did !== session.did) {
      draft = null;
      state.scrobbleDraft.value = null;
      writeStoredDraft(null);
    }
    if (draft === null) {
      const stored = readStoredDraft();
      if (stored?.did === session.did) {
        draft = stored;
        state.scrobbleDraft.value = stored;
        // Keeps the zone an older draft was just given, should the browser's own change later.
        writeStoredDraft(stored);
        draftRevision.set(state, stored.revision);
      } else if (stored !== null) {
        writeStoredDraft(null);
      }
    }
  }
  state.session.value = session;
  state.handle.value = session ? (handle ?? session.handle) : null;
  state.reauthRequired.value = reauthRequired;
}

/** Updates the active account's non-secret scrobble draft in memory. */
export function setScrobbleDraft(state: AppState, values: ScrobbleDraftValues): void {
  const did = state.session.value?.did;
  if (did === undefined) return;
  const revision = (draftRevision.get(state) ?? 0) + 1;
  draftRevision.set(state, revision);
  const draft = { did, revision, values: { ...values } };
  state.scrobbleDraft.value = draft;
  writeStoredDraft(draft);
}

export function clearScrobbleDraft(state: AppState): void {
  state.scrobbleDraft.value = null;
  writeStoredDraft(null);
}

export const AppStateContext = createContext<AppState | null>(null);

export function useAppState(): AppState {
  const state = useContext(AppStateContext);
  if (state === null) throw new Error('useAppState() needs an <AppStateContext.Provider> (see web/src/app.tsx)');
  return state;
}
