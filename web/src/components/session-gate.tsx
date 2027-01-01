// The one place that decides whether account data may be seen.
//
// SessionClient locks when another account may be signed in. What belongs to
// the account stays mounted and keeps its size, so drafts, scroll position and
// focus are as they were once the same session is confirmed. Another session
// publishes itself before the lock opens, and the screens drop what belonged to
// the earlier one.
//
// A private screen is gated as a whole. A public screen stays in sight, and
// wraps each part that a signed-out visitor would not see in a PrivatePart.

import { type ComponentChildren, Fragment, type RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { sessionClient } from '../session/client';
import { LoadingState } from './state-views';

/** A check that takes longer than this says so. */
const SLOW_CHECK_MS = 300;

interface PrivatePartProps {
  /** The element to hide. By default a wrapper that takes no part in the layout. */
  as?: 'div' | 'li' | 'p' | 'span';
  /** False for content that turned out to be public. */
  when?: boolean;
  class?: string;
  role?: 'alert' | 'status';
  children: ComponentChildren;
}

/** Hides its content in place, from everyone, until the session it belongs to is confirmed. */
export function PrivatePart({ as, when = true, class: className, role, children }: PrivatePartProps) {
  const locked = sessionClient().lock.value !== 'open' && when;
  const wasLocked = useRef(false);
  const content = useRef<HTMLElement>(null);
  const focused = useRef<Element | null>(null);
  // Read before this render hides the content, which takes the focus away.
  if (locked && !wasLocked.current)
    focused.current = content.current?.contains(document.activeElement) ? document.activeElement : null;
  wasLocked.current = locked;
  useLayoutEffect(() => {
    if (!locked && document.activeElement === document.body)
      (focused.current as HTMLElement | null)?.focus({ preventScroll: true });
  }, [locked]);
  const Tag = (as ?? 'div') as 'div';
  return (
    <Tag
      ref={content as RefObject<HTMLDivElement>}
      class={className ?? (as === undefined ? 'private-part' : undefined)}
      role={role}
      inert={locked}
    >
      {children}
    </Tag>
  );
}

/** A screen that shows nothing but account data. */
export function SessionGate({ children }: { children: ComponentChildren }) {
  const lock = sessionClient().lock.value;
  return (
    <div class="session-gate">
      {lock !== 'open' ? (
        <div key="notice" class="session-gate-notice">
          {lock === 'failed' ? <CheckFailed>This page stays hidden until it can be.</CheckFailed> : <Checking />}
        </div>
      ) : null}
      <PrivatePart key="content">{children}</PrivatePart>
    </div>
  );
}

/** A screen that hides its own private parts. It only has to offer the retry. */
export function PublicScreen({ children }: { children: ComponentChildren }) {
  return (
    <>
      {sessionClient().lock.value === 'failed' ? (
        <div key="notice" class="public-screen-notice">
          <CheckFailed>What belongs to your account stays hidden until it can be.</CheckFailed>
        </div>
      ) : null}
      <Fragment key="content">{children}</Fragment>
    </>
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

function CheckFailed({ children }: { children: ComponentChildren }) {
  return (
    <div class="state state-error" role="alert" data-state="session-check-failed">
      <p class="state-title">Your sign-in could not be checked.</p>
      <p>{children}</p>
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
