// /signin (M7.2.1; ADR 0004 §5.1 step 1).
//
// Takes a handle (or DID) and starts the browser OAuth redirect through the
// session controller, which asks for the granular repo scopes of the
// deployment's prefix. A failure, including one the OAuth callback sends back
// as `?error=<code>`, shows the fixed recovery text for its code, so upstream
// details and OAuth values are never shown.

import { useEffect, useRef, useState } from 'preact/hooks';
import { useServices } from '../components/services';
import { PrivatePart } from '../components/session-gate';
import { useSessionHandle } from '../components/session-identity';
import { SignInStartError } from '../session/client';
import { useAppState } from '../state/store';

type Phase = { kind: 'idle' } | { kind: 'redirecting' } | { kind: 'error'; error: unknown };

/** The codes GET /oauth/callback (worker/src/http/auth.ts) redirects here with. */
const CALLBACK_TEXT: Readonly<Record<string, string>> = {
  denied: 'Authorization was cancelled. You can try signing in again.',
  expired:
    'This sign-in request expired, was already used or started in another browser. Start again to get a new one.',
  mismatch: 'Your account provider did not confirm the handle you entered. Check the handle and try again.',
  not_allowed: 'This account is not allowed to sign in here. You can try another account.',
  provider: 'Your account provider could not complete the sign-in. Try again in a moment.',
};
const CALLBACK_FALLBACK = 'Sign-in did not complete. Check your handle and try again.';

/**
 * The same for each refusal of POST /api/v1/auth/start. A 422 is a malformed
 * handle, one without an account or one its account does not claim, and a 502
 * is a failed lookup or a failed provider; the code does not say which.
 */
function startText({ status, code }: SignInStartError): string | undefined {
  switch (status) {
    case 403:
      if (code === 'signin_not_allowed') return CALLBACK_TEXT.not_allowed;
      return code === 'csrf_failed' ? 'This page could not start the sign-in. Reload it and try again.' : undefined;
    case 422:
      return 'This handle could not be matched to an account. Check the spelling and try again.';
    case 429:
      return 'Too many sign-in attempts. Wait a minute and try again.';
    case 502:
      return 'Your account or its provider could not be checked right now. The handle may be correct, so try again in a moment.';
    default:
      return undefined;
  }
}

export default function SignIn() {
  const state = useAppState();
  const session = state.session.value;
  const reauthRequired = state.reauthRequired.value;
  const verifiedHandle = state.handle.value;
  useSessionHandle();
  // Whose form this is. A session that only expired keeps it, and so does a visitor whom no session has replaced.
  const owner = useRef<string | null>(null);
  if (session !== null) owner.current = session.csrfToken;
  else if (reauthRequired) owner.current ??= 'expired';
  else owner.current = 'nobody';

  if (session !== null && session.status === 'active') {
    const canResumeDraft = state.scrobbleDraft.value?.did === session.did && state.canPublish.value;
    return (
      <section aria-labelledby="page-title">
        <h1 id="page-title">Sign in</h1>
        <PrivatePart>
          <p>
            You are signed in as <strong>{verifiedHandle ? `@${verifiedHandle}` : 'your account'}</strong>.{' '}
            <a href="/feed">Go to the feed</a> or <a href="/settings">manage your session</a>.
          </p>
          {canResumeDraft ? (
            <p>
              <a href="/scrobble">Return to your saved scrobble draft</a>
            </p>
          ) : null}
        </PrivatePart>
      </section>
    );
  }

  return (
    <section aria-labelledby="page-title">
      <h1 id="page-title">Sign in</h1>
      <p>
        Sign in with your AT Protocol account. Your provider asks you to allow this app to write music records to your
        repository; this app never sees your password.
      </p>
      {reauthRequired ? (
        <PrivatePart as="p" role="status">
          Your previous session has ended. Sign in again to keep publishing.
        </PrivatePart>
      ) : null}
      <SignInForm key={owner.current} />
    </section>
  );
}

/** What is typed here, and how far the sign-in got, goes with the form when another session takes over. */
function SignInForm() {
  const state = useAppState();
  const services = useServices();
  const [handle, setHandleState] = useState('');
  // The latest input, updated synchronously, so a submit right after typing uses it.
  const handleRef = useRef(handle);
  const setHandle = (value: string) => {
    handleRef.current = value;
    setHandleState(value);
  };
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const inputRef = useRef<HTMLInputElement>(null);
  /** The attempt whose outcome the form waits for. */
  const attempt = useRef<object | null>(null);
  const [gone] = useState(() => new AbortController());
  useEffect(() => () => gone.abort(), [gone]);

  // Back from the authorization server through the back/forward cache: the
  // redirect did not complete, so the form is usable again.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      attempt.current = null;
      setPhase({ kind: 'idle' });
    };
    addEventListener('pageshow', onShow);
    return () => removeEventListener('pageshow', onShow);
  }, []);

  useEffect(() => {
    const onFocus = () => {
      // The user may close the OAuth popup without completing sign-in. Let
      // them retry instead of leaving the form disabled indefinitely.
      if (!state.reauthRequired.value || attempt.current === null) return;
      attempt.current = null;
      setPhase({ kind: 'idle' });
    };
    addEventListener('focus', onFocus);
    return () => removeEventListener('focus', onFocus);
  }, [state]);

  const start = async () => {
    if (attempt.current !== null) return;
    const mine = {};
    attempt.current = mine;
    setPhase({ kind: 'redirecting' });
    try {
      if (state.reauthRequired.value && services.reauthenticate) {
        await services.reauthenticate(handleRef.current, gone.signal);
        return;
      }
      const port = await services.session();
      await port.signIn(handleRef.current, gone.signal);
      // The library is navigating away to the authorization server.
    } catch (error) {
      if (attempt.current !== mine) return;
      attempt.current = null;
      setPhase({ kind: 'error', error });
      inputRef.current?.focus();
    }
  };

  const callbackError = new URLSearchParams(window.location.search).get('error');
  const recoveryMessage =
    callbackError === null
      ? null
      : Object.hasOwn(CALLBACK_TEXT, callbackError)
        ? CALLBACK_TEXT[callbackError]!
        : CALLBACK_FALLBACK;
  const startError = phase.kind === 'error' && phase.error instanceof SignInStartError ? phase.error : null;
  const message =
    phase.kind === 'error'
      ? {
          title: 'Sign-in could not be started',
          message:
            startError === null && state.reauthRequired.value
              ? 'Allow sign-in popups for this site, then try again.'
              : ((startError && startText(startError)) ?? 'Check the handle and try again.'),
        }
      : recoveryMessage !== null
        ? { title: 'Sign-in did not complete', message: recoveryMessage }
        : null;
  const fieldError = startError?.status === 422;

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void start();
      }}
    >
      <PrivatePart class="field">
        <label for="signin-handle">Your handle</label>
        <input
          ref={inputRef}
          id="signin-handle"
          name="handle"
          type="text"
          autoComplete="username"
          autoCapitalize="none"
          spellcheck={false}
          required
          aria-invalid={fieldError ? 'true' : undefined}
          aria-describedby={message ? 'signin-hint signin-error' : 'signin-hint'}
          value={handle}
          onInput={(e) => setHandle((e.currentTarget as HTMLInputElement).value)}
        />
        <span class="field-hint" id="signin-hint">
          For example alice.example.social or your own domain.
        </span>
      </PrivatePart>
      {message ? (
        // Everyone may see what the callback said, but while locked the page has one retry button of its own.
        <PrivatePart when={phase.kind === 'error'}>
          <div class="state state-error" role="alert" id="signin-error">
            <p class="state-title">{message.title}</p>
            <p>{message.message}</p>
            <PrivatePart as="span">
              <button type="submit">Try again</button>
            </PrivatePart>
          </div>
        </PrivatePart>
      ) : null}
      <PrivatePart>
        {phase.kind === 'redirecting' ? (
          <p role="status" data-state="loading">
            {state.reauthRequired.value ? 'Opening a sign-in window…' : 'Contacting your account provider…'}
          </p>
        ) : null}
        {message ? null : (
          <button type="submit" disabled={phase.kind === 'redirecting'}>
            Sign in
          </button>
        )}
      </PrivatePart>
    </form>
  );
}
