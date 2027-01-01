// The one place that decides whether a screen with account data may be seen.
//
// SessionClient locks when another account may be signed in. The screen stays
// mounted and keeps its size, so drafts, scroll position and focus are as they
// were once the same session is confirmed. Another session publishes itself
// before the lock opens, and the screens drop what belonged to the earlier one.

import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { sessionClient } from '../session/client';
import { LoadingState } from './state-views';

/** A check that takes longer than this says so. */
const SLOW_CHECK_MS = 300;

export function SessionGate({ children }: { children: ComponentChildren }) {
  const lock = sessionClient().lock.value;
  const locked = lock !== 'open';
  const wasLocked = useRef(false);
  const content = useRef<HTMLDivElement>(null);
  const focused = useRef<Element | null>(null);
  // Read before this render hides the content, which takes the focus away.
  if (locked && !wasLocked.current)
    focused.current = content.current?.contains(document.activeElement) ? document.activeElement : null;
  wasLocked.current = locked;
  useLayoutEffect(() => {
    if (!locked && document.activeElement === document.body)
      (focused.current as HTMLElement | null)?.focus({ preventScroll: true });
  }, [locked]);
  return (
    <div class="session-gate">
      {locked ? (
        <div key="notice" class="session-gate-notice">
          {lock === 'failed' ? <CheckFailed /> : <Checking />}
        </div>
      ) : null}
      <div key="content" ref={content} inert={locked}>
        {children}
      </div>
    </div>
  );
}

function Checking() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_CHECK_MS);
    return () => clearTimeout(timer);
  }, []);
  return slow ? <LoadingState label="Checking your sign-in…" /> : null;
}

function CheckFailed() {
  return (
    <div class="state state-error" role="alert" data-state="session-check-failed">
      <p class="state-title">Your sign-in could not be checked.</p>
      <p>This page stays hidden until it can be.</p>
      <button
        type="button"
        onClick={() =>
          void sessionClient()
            .returned({ hide: true })
            .catch(() => undefined)
        }
      >
        Try again
      </button>
    </div>
  );
}
