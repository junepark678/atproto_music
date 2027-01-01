import type { SessionClient } from './client';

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

/** Notify other same-origin tabs that the cookie session may have changed. No session data is sent. */
export function announceSessionReady(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(CHANNEL_NAME);
  channel.postMessage(MESSAGE);
  channel.close();
}

/** Read the cookie session again whenever another same-origin context may have changed it. */
export function listenForSessionReady(client: SessionClient): () => void {
  // A hidden tab checks when it is shown.
  const check = (join: boolean) => {
    if (!document.hidden) client.refresh({ join }).catch(() => undefined);
  };
  const onMessage = (event: MessageEvent<unknown>) => {
    if (event.data === MESSAGE) check(false);
  };
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL_NAME);
  channel?.addEventListener('message', onMessage);
  // Showing a tab also focuses it, so focus joins the read that visibility starts.
  const onFocus = () => check(true);
  const onVisibility = () => check(false);
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    channel?.removeEventListener('message', onMessage);
    channel?.close();
    window.removeEventListener('focus', onFocus);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
