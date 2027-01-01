import type { Did } from '@atmusic/core/api-types';
import { useEffect, useRef, useState } from 'preact/hooks';
import { approveLastfmAuthorization, listCredentials } from '../api/account';
import { formatLocalTimeMs } from '../components/format';
import { sessionGuard, useSessionScope } from '../components/session-scope';
import { ErrorState, LoadingState, SignInPrompt } from '../components/state-views';
import type { Session } from '../session/client';
import { useAppState } from '../state/store';

export default function LastfmAuthorize() {
  const session = useAppState().session.value;
  const scope = useSessionScope();
  const ownerDid = useRef(session?.did ?? null);
  const [requestedAtMs] = useState(() => Date.now());
  if (ownerDid.current === null && session !== null) ownerDid.current = session.did;
  if (!session || !scope)
    return (
      <section aria-labelledby="page-title">
        <h1 id="page-title">Last.fm authorization</h1>
        <SignInPrompt>Sign in before authorizing a Last.fm application.</SignInPrompt>
      </section>
    );
  return (
    <SessionAuthorization
      key={scope.id}
      session={session}
      expectedDid={ownerDid.current ?? session.did}
      requestedAtMs={requestedAtMs}
    />
  );
}

/** The application details, the approval and its outcome belong to one session and are unmounted with it. */
function SessionAuthorization({
  session,
  expectedDid,
  requestedAtMs,
}: {
  session: Session;
  expectedDid: Did;
  requestedAtMs: number;
}) {
  const state = useAppState();
  const [isCurrent] = useState(() => sessionGuard(state));
  const params = new URLSearchParams(window.location.search);
  const apiKey = params.get('api_key') ?? '';
  const token = params.get('token') ?? undefined;
  const callback = params.get('cb');
  const callbackHost = (() => {
    try {
      return callback ? new URL(callback).host : 'No callback requested';
    } catch {
      return 'Invalid callback';
    }
  })();
  const [clientName, setClientName] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [decision, setDecision] = useState<'pending' | 'approved' | 'denied'>('pending');
  useEffect(() => {
    void listCredentials(session.did).then(
      (value) => setClientName(value.lastfmApps.find((app) => app.apiKey === apiKey)?.name ?? null),
      (e) => {
        setClientName(null);
        // An approval may have failed first, and its error says more.
        setError((current: unknown) => current ?? e);
      },
    );
  }, [apiKey]);
  const canApprove = session.status === 'active' && session.did === expectedDid;
  const approve = async () => {
    if (!canApprove) return;
    setBusy(true);
    setError(null);
    try {
      const result = await approveLastfmAuthorization(apiKey, expectedDid, token);
      if (!isCurrent()) return;
      if (!callback) {
        setDecision('approved');
        window.history.replaceState(null, '', window.location.pathname);
        return;
      }
      const hash = callback.indexOf('#');
      const base = hash < 0 ? callback : callback.slice(0, hash);
      const fragment = hash < 0 ? '' : callback.slice(hash);
      const separator = base.includes('?') ? (base.endsWith('?') || base.endsWith('&') ? '' : '&') : '?';
      window.location.assign(`${base}${separator}token=${encodeURIComponent(result.token)}${fragment}`);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const deny = () => {
    setDecision('denied');
    window.history.replaceState(null, '', window.location.pathname);
  };
  return (
    <section aria-labelledby="page-title">
      <h1 id="page-title">Authorize Last.fm application</h1>
      {error && <ErrorState title="Authorization could not be completed." error={error} />}
      {decision === 'denied' ? (
        <p role="status">Authorization denied. This application was not given access.</p>
      ) : decision === 'approved' ? (
        <p role="status">Authorization approved.</p>
      ) : (
        <>
          <p>Allow this application to use your Last.fm account?</p>
          <dl>
            <dt>Application</dt>
            <dd>
              {clientName === null ? (
                <>
                  <strong>Unverified application</strong> <span>(not issued by this service)</span>
                </>
              ) : (
                clientName
              )}
            </dd>
            <dt>Requested</dt>
            <dd>{formatLocalTimeMs(requestedAtMs, { zone: true })}</dd>
            <dt>Callback host</dt>
            <dd>
              <strong>{callbackHost}</strong>
            </dd>
          </dl>
          {clientName === null && <p role="note">Only approve if you recognize and trust this application.</p>}
          {!canApprove ? <p role="status">Sign in again before authorizing this application.</p> : null}
          <div>
            {/* biome-ignore lint/a11y/noAutofocus: Deny is the safe default for this authorization prompt. */}
            <button type="button" disabled={busy || !apiKey} onClick={deny} autoFocus>
              Deny
            </button>{' '}
            <button type="button" disabled={busy || !apiKey || !canApprove} onClick={() => void approve()}>
              {busy ? 'Authorizing…' : 'Approve'}
            </button>
          </div>
        </>
      )}
      {clientName === undefined && !error && <LoadingState label="Checking application details…" />}
    </section>
  );
}
