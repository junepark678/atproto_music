import type { Did } from '@atmusic/core/api-types';
import type { Session, SessionClient } from './client';
import { forgetAccount } from './forget-account';

const CHANNEL_NAME = 'atmusic-session';
const MESSAGE = 'session-ready';
export const REAUTH_POPUP_MARKER = 'atmusic:reauth-popup';
/** Set by the tab that leaves for an ordinary sign-in, and consumed when it comes back signed in. */
export const SIGN_IN_MARKER = 'atmusic:sign-in';

/** Consume a marker that distinguishes an OAuth callback from a normal app reload. */
function consumeMarker(storage: Pick<Storage, 'getItem' | 'removeItem'>, marker: string): boolean {
  try {
    if (storage.getItem(marker) !== '1') return false;
    storage.removeItem(marker);
    return true;
  } catch {
    return false;
  }
}

/** Announce and close only the context explicitly opened for reauthentication. */
export function finishReauthPopup(
  storage: Pick<Storage, 'getItem' | 'removeItem'>,
  notify: () => void = announceSessionReady,
  close: () => void = () => window.close(),
): boolean {
  if (!consumeMarker(storage, REAUTH_POPUP_MARKER)) return false;
  try {
    notify();
  } catch {
    // Popup closure is best-effort; the parent can also refresh on focus.
  }
  try {
    close();
  } catch {
    // Browsers may refuse to close a context they do not consider a popup.
  }
  return true;
}

/** Tell the other tabs when this one has just come back from an ordinary sign-in. */
export function announceSignIn(
  storage: Pick<Storage, 'getItem' | 'removeItem'>,
  notify: () => void = announceSessionReady,
): void {
  if (consumeMarker(storage, SIGN_IN_MARKER)) notify();
}

function post(message: unknown): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(CHANNEL_NAME);
  channel.postMessage(message);
  channel.close();
}

/** Notify other same-origin tabs that the cookie session may have changed. No session data is sent. */
export function announceSessionReady(): void {
  post(MESSAGE);
}

/** Tell the other tabs which session was signed out of. Its token is worth nothing any more. */
export function announceSignedOut(ended: Session): void {
  post({ signedOut: ended.csrfToken });
}

/** As announceSignedOut, for a session that ended together with all others of its account. */
export function announceAccessRemoved(ended: Session): void {
  post({ signedOut: ended.csrfToken, accessRemoved: ended.did });
}

/** Showing a tab also focuses it; a focus this soon after belongs to the same return. */
const SAME_RETURN_MS = 1_000;

/** Read the cookie session again whenever another same-origin context may have changed it. */
export function listenForSessionReady(client: SessionClient): () => void {
  const onMessage = ({ data }: MessageEvent<unknown>) => {
    const { signedOut: ended, accessRemoved } = (data ?? {}) as { signedOut?: unknown; accessRemoved?: unknown };
    if (typeof accessRemoved === 'string') {
      forgetAccount(accessRemoved as Did);
      if (client.accessRemovedElsewhere(accessRemoved as Did)) return;
    } else if (typeof ended === 'string') {
      if (client.signedOutElsewhere(ended)) return;
    } else if (data !== MESSAGE) return;
    // A hidden tab checks when it is shown, unless it would publish an older answer before that.
    if (!document.hidden || client.reading) client.refresh({ hide: true }).catch(() => undefined);
  };
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL_NAME);
  channel?.addEventListener('message', onMessage);
  let shownAt = Number.NEGATIVE_INFINITY;
  const onBlur = () => {
    shownAt = Number.NEGATIVE_INFINITY;
  };
  const onVisibility = () => {
    if (document.hidden) return onBlur();
    shownAt = performance.now();
    client.returned({ hide: true }).catch(() => undefined);
  };
  const onFocus = () => {
    if (document.hidden) return;
    const sameReturn = performance.now() - shownAt < SAME_RETURN_MS;
    shownAt = Number.NEGATIVE_INFINITY;
    // The page was in sight all along, and hiding it now would swallow the click that focused it.
    if (!sameReturn) client.returned({ hide: false }).catch(() => undefined);
  };
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    channel?.removeEventListener('message', onMessage);
    channel?.close();
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
