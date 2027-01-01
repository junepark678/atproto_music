import type { Did } from '@atmusic/core/api-types';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  type CreatedLastfmApp,
  type CreatedSecret,
  type Credentials,
  createAppPassword,
  createLastfmApp,
  createListenbrainzToken,
  listCredentials,
  revokeAppPassword,
  revokeLastfmSession,
  revokeListenbrainzToken,
} from '../api/account';
import { formatLocalDate } from '../components/format';
import { sessionGuard, useSessionScope } from '../components/session-scope';
import { SettingsNav } from '../components/settings-nav';
import { ActionError, EmptyState, ErrorState, LoadingState, SignInPrompt } from '../components/state-views';
import type { Session } from '../session/client';
import { useAppState } from '../state/store';

export default function SettingsCredentials() {
  const session = useAppState().session.value;
  const scope = useSessionScope();
  const ownerDid = useRef(session?.did ?? null);
  if (ownerDid.current === null && session !== null) ownerDid.current = session.did;
  if (!session || !scope)
    return (
      <section aria-labelledby="page-title">
        <h1 id="page-title">Credentials</h1>
        <SettingsNav />
        <SignInPrompt>Sign in to manage credentials.</SignInPrompt>
      </section>
    );
  return <SessionCredentials key={scope.id} session={session} expectedDid={ownerDid.current ?? session.did} />;
}

/** Everything here, one-time secrets included, belongs to one session and is unmounted with it. */
function SessionCredentials({ session, expectedDid }: { session: Session; expectedDid: Did }) {
  const state = useAppState();
  const [isCurrent] = useState(() => sessionGuard(state));
  const readGeneration = useRef(0);
  const acting = useRef(false);
  const [credentials, setCredentials] = useState<Credentials | null>(null);
  const [listError, setListError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  /** Whether the latest read has finished. */
  const [settled, setSettled] = useState(false);
  const [secret, setSecret] = useState<CreatedSecret | CreatedLastfmApp | null>(null);
  const [label, setLabel] = useState('');
  const [tokenLabel, setTokenLabel] = useState('');
  const [appName, setAppName] = useState('');
  const [busy, setBusy] = useState(false);
  const canManage = session.status === 'active' && session.did === expectedDid;
  const refresh = async () => {
    const generation = ++readGeneration.current;
    const isLatest = () => isCurrent() && generation === readGeneration.current;
    setSettled(false);
    try {
      const value = await listCredentials(session.did);
      if (!isLatest()) return;
      setCredentials(value);
      setListError(null);
    } catch (error) {
      if (!isLatest()) return;
      setListError(error);
    }
    setSettled(true);
  };
  useEffect(() => {
    void refresh();
  }, []);
  useEffect(() => {
    const clear = () => setSecret(null);
    window.addEventListener('popstate', clear);
    return () => window.removeEventListener('popstate', clear);
  }, []);
  /** One action at a time; its result counts only in the session that started it. */
  const run = async <T,>(request: () => Promise<T>, accept?: (result: T) => void) => {
    if (!canManage || acting.current) return;
    acting.current = true;
    setBusy(true);
    setActionError(null);
    try {
      const result = await request();
      if (!isCurrent()) return;
      accept?.(result);
      await refresh();
    } catch (error) {
      if (isCurrent()) setActionError(error);
    } finally {
      acting.current = false;
      setBusy(false);
    }
  };
  const create = (
    event: Event,
    value: string,
    request: (value: string, did: Did) => Promise<CreatedSecret | CreatedLastfmApp>,
    clearInput: (value: string) => void,
  ) => {
    event.preventDefault();
    const name = value.trim();
    if (!name) return;
    void run(
      () => request(name, expectedDid),
      (created) => {
        setSecret(created);
        clearInput('');
      },
    );
  };
  return (
    <section aria-labelledby="page-title">
      <h1 id="page-title">Credentials</h1>
      <SettingsNav />
      <p>New secrets are shown once. Copy and save them before leaving this page.</p>
      {!canManage && <p role="status">Sign in again before changing credentials.</p>}
      {actionError && (
        <ActionError
          title="Credentials could not be updated."
          error={actionError}
          onDismiss={() => setActionError(null)}
        />
      )}
      {listError && (
        <ErrorState title="Credentials could not be loaded." error={listError} onRetry={() => void refresh()} />
      )}
      {secret && (
        <section aria-labelledby="secret-title">
          <h2 id="secret-title">Save this secret now</h2>
          {'password' in secret ? (
            <label>
              App password
              <input readOnly value={secret.password} onFocus={(e) => e.currentTarget.select()} />
            </label>
          ) : 'token' in secret ? (
            <label>
              ListenBrainz token
              <input readOnly value={secret.token} onFocus={(e) => e.currentTarget.select()} />
            </label>
          ) : (
            <>
              <label>
                Last.fm API key
                <input readOnly value={secret.apiKey} onFocus={(e) => e.currentTarget.select()} />
              </label>
              <label>
                Last.fm shared secret
                <input readOnly value={secret.sharedSecret} onFocus={(e) => e.currentTarget.select()} />
              </label>
            </>
          )}
          <button type="button" onClick={() => setSecret(null)}>
            I’ve saved it
          </button>
        </section>
      )}
      <section aria-labelledby="passwords-title">
        <h2 id="passwords-title">App passwords</h2>
        {canManage ? (
          <form onSubmit={(e) => create(e, label, createAppPassword, setLabel)}>
            <label for="credential-label">Label</label>
            <input
              id="credential-label"
              value={label}
              onInput={(e) => setLabel((e.currentTarget as HTMLInputElement).value)}
              required
            />
            <button type="submit" disabled={busy || !label.trim()}>
              Create app password
            </button>
          </form>
        ) : null}
        {credentials === null ? (
          settled ? null : (
            <LoadingState label="Loading credentials…" />
          )
        ) : credentials.appPasswords.length === 0 ? (
          <EmptyState>No app passwords.</EmptyState>
        ) : (
          <ul>
            {credentials.appPasswords.map((item) => (
              <li key={item.id}>
                {item.label} · created {formatLocalDate(item.createdAt)}{' '}
                {canManage ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void run(() => revokeAppPassword(item.id, expectedDid))}
                  >
                    Revoke
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-labelledby="tokens-title">
        <h2 id="tokens-title">ListenBrainz tokens</h2>
        {canManage ? (
          <form onSubmit={(e) => create(e, tokenLabel, createListenbrainzToken, setTokenLabel)}>
            <label for="token-label">Label</label>
            <input
              id="token-label"
              value={tokenLabel}
              onInput={(e) => setTokenLabel((e.currentTarget as HTMLInputElement).value)}
              required
            />
            <button type="submit" disabled={busy || !tokenLabel.trim()}>
              Create ListenBrainz token
            </button>
          </form>
        ) : null}
        {credentials &&
          (credentials.listenbrainzTokens.length === 0 ? (
            <EmptyState>No ListenBrainz tokens.</EmptyState>
          ) : (
            <ul>
              {credentials.listenbrainzTokens.map((item) => (
                <li key={item.id}>
                  {item.label} · created {formatLocalDate(item.createdAt)}{' '}
                  {canManage ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void run(() => revokeListenbrainzToken(item.id, expectedDid))}
                    >
                      Revoke
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ))}
      </section>
      <section aria-labelledby="lastfm-apps-title">
        <h2 id="lastfm-apps-title">Last.fm applications</h2>
        {canManage ? (
          <form onSubmit={(e) => create(e, appName, createLastfmApp, setAppName)}>
            <label for="lastfm-app-name">Application name</label>
            <input
              id="lastfm-app-name"
              value={appName}
              onInput={(e) => setAppName((e.currentTarget as HTMLInputElement).value)}
              required
            />
            <button type="submit" disabled={busy || !appName.trim()}>
              Create Last.fm app
            </button>
          </form>
        ) : null}
        {credentials?.lastfmApps.length ? (
          <ul>
            {credentials.lastfmApps.map((app) => (
              <li key={app.apiKey}>
                {app.name} · created {formatLocalDate(app.createdAt)}
              </li>
            ))}
          </ul>
        ) : null}
      </section>
      <section aria-labelledby="sessions-title">
        <h2 id="sessions-title">Last.fm sessions</h2>
        {credentials?.lastfmSessions.length ? (
          <ul>
            {credentials.lastfmSessions.map((item) => (
              <li key={item.id}>
                {item.clientName} · created {formatLocalDate(item.createdAt)}{' '}
                {canManage ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void run(() => revokeLastfmSession(item.id, expectedDid))}
                  >
                    Revoke
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : credentials ? (
          <EmptyState>No Last.fm sessions.</EmptyState>
        ) : null}
      </section>
    </section>
  );
}
