import type { Did } from '@atmusic/core/api-types';
import { useEffect, useRef, useState } from 'preact/hooks';
import { addListenbrainzLink, type Link, listLinks, patchLink, startLastfmLink, unlink } from '../api/account';
import { formatLocalTime, scrubDids } from '../components/format';
import { notBefore } from '../components/refresh-lane';
import { sessionGuard, useSessionScope } from '../components/session-scope';
import { SettingsNav } from '../components/settings-nav';
import { ActionError, EmptyState, ErrorState, LoadingState, SignInPrompt } from '../components/state-views';
import { usePolledRead } from '../components/use-refresh';
import type { Session } from '../session/client';
import { useAppState } from '../state/store';

type SettingsPatch = Parameters<typeof patchLink>[1];

const serviceName = (service: Link['service']) => (service === 'lastfm' ? 'Last.fm' : 'ListenBrainz');

function syncStatus(link: Link) {
  if (link.status === 'revoked' || link.sync?.needsReauth) return { label: 'Needs reconnect', value: 'reconnect' };
  if (link.status === 'error' || terminalSyncError(link) || terminalForwardError(link))
    return { label: 'Error', value: 'error' };
  return { label: 'Active', value: 'active' };
}

const terminalPullHolds = new Set([
  'upstream_unauthorized',
  'retry_exhausted',
  'remote_user_not_found',
  'lastfm_key_rejected',
  'lastfm_error',
  'listenbrainz_page_saturated',
]);
const retryableLastfmForwardCodes = new Set(['8', '11', '16', '29']);

function terminalSyncError(link: Link): boolean {
  return (
    Boolean(link.sync?.holdReason && terminalPullHolds.has(link.sync.holdReason)) ||
    link.sync?.backfill.lastError === 'retry_exhausted'
  );
}

function terminalForwardError(link: Link): boolean {
  if (!link.lastError) return false;
  if (link.lastError === 'lastfm_key_rejected' || link.lastError === 'invalid_payload') return true;
  const lastfmCode = /^lastfm_error_(\d+)$/.exec(link.lastError);
  if (lastfmCode) return !retryableLastfmForwardCodes.has(lastfmCode[1]!);
  const httpStatus = /^http_(\d{3})$/.exec(link.lastError);
  return Boolean(httpStatus && Number(httpStatus[1]) >= 400 && Number(httpStatus[1]) < 500 && httpStatus[1] !== '429');
}

function holdWords(reason: string, service: string): string | undefined {
  const copy: Record<string, string> = {
    upstream_unauthorized: `${service} rejected the saved connection. Reconnect your account to resume importing.`,
    retry_exhausted: `Repeated attempts to import from ${service} failed. Reconnect the account, or turn importing off and on to restart sync.`,
    remote_user_not_found: `${service} could not find the connected account. Check the account details and reconnect it.`,
    lastfm_key_rejected: `Last.fm is rejecting this server's API key. Syncing is paused.`,
    lastfm_error: `Last.fm stopped accepting sync requests. Reconnect the account, or turn importing off and on to restart sync.`,
    listenbrainz_page_saturated: `ListenBrainz returned more history than can be safely imported in one pass. Importing is paused.`,
    session_missing: `Your app sign-in is unavailable. Sign in again and grant the requested access to resume importing.`,
    reauth_required: `Sign in to this app again and grant the requested access to resume importing.`,
    publication_disabled: `Importing is disabled by this app's server settings.`,
    scope_insufficient: `This app needs permission to write to your account. Sign in again and grant the requested access.`,
    session_restore_transient: `This app is temporarily restoring your sign-in. Importing will resume when that finishes.`,
    legacy_dedupe_coverage: `Importing from ${service} is waiting for older history to be checked for duplicates.`,
    staging_capacity: `Importing from ${service} is temporarily waiting for queue capacity.`,
    credential_unavailable: `The saved ${service} connection is temporarily unavailable. Try again later.`,
    lastfm_not_configured: `Last.fm importing is not configured on this server.`,
    listenbrainz_not_configured: `ListenBrainz importing is not configured on this server.`,
    upstream_retry: `${service} could not be reached. Importing will retry later.`,
  };
  return copy[reason];
}

function lastSynced(link: Link): string | undefined {
  const candidates = [link.sync?.lastSuccessAt, link.sync?.lastPulledAt].filter(
    (value): value is string => value !== undefined && !Number.isNaN(Date.parse(value)),
  );
  return candidates.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

function errorWords(error: string, service: string, history = false): string {
  const advice =
    error === 'session_revoked' || error === 'token_revoked'
      ? `${service} disconnected this app. Reconnect to resume syncing.`
      : error === 'credential_unreadable'
        ? "Saved credentials couldn't be read. Reconnect to resume syncing."
        : error === 'lastfm_key_rejected'
          ? "Last.fm is rejecting this server's API key. Syncing is paused."
          : error === 'retry_exhausted'
            ? history
              ? 'Sending listening history was skipped after repeated failures. Turn sending scrobbles off and on to restart the history run.'
              : `Repeated attempts to sync with ${service} failed. Check the connection and try again.`
            : /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(error)
              ? `Syncing with ${service} stopped after an error. Check the connection and try again.`
              : `Syncing with ${service} stopped after an error. Check the connection or server settings.`;
  return advice;
}

export default function SettingsLinks() {
  const session = useAppState().session.value;
  const scope = useSessionScope();
  const ownerDid = useRef(session?.did ?? null);
  if (ownerDid.current === null && session !== null) ownerDid.current = session.did;
  if (!session || !scope)
    return (
      <section aria-labelledby="page-title">
        <h1 id="page-title">Connected services</h1>
        <SettingsNav />
        <SignInPrompt>Sign in to manage connected services.</SignInPrompt>
      </section>
    );
  return <SessionLinks key={scope.id} session={session} expectedDid={ownerDid.current ?? session.did} />;
}

/** The links, a typed token and pending actions belong to one session and are unmounted with it. */
function SessionLinks({ session, expectedDid }: { session: Session; expectedDid: Did }) {
  const state = useAppState();
  const [isCurrentSession] = useState(() => sessionGuard(state));
  /** As the server last confirmed them. */
  const [links, setLinks] = useState<Link[] | null>(null);
  /** The change being sent, which shows only until its request settles. */
  const [change, setChange] = useState<{ id: string; patch: SettingsPatch } | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [listError, setListError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [message, setMessage] = useState('');
  const actions = useRef({ started: 0, pending: 0 });
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const canManage = session.status === 'active' && session.did === expectedDid;
  const lane = usePolledRead(
    async () => {
      // A pending action asks for a read when it ends, and one that starts during this read makes the answer stale.
      if (actions.current.pending > 0) return null;
      const { started } = actions.current;
      try {
        const { items } = await listLinks(session.did);
        if (started !== actions.current.started) return null;
        setLinks(items);
        setListError(null);
        return null;
      } catch (e) {
        if (started === actions.current.started) setListError(e);
        return notBefore(e);
      }
    },
    30_000,
    [],
  );

  /** An action's outcome counts only while it is the latest one, on this page and in this session. */
  async function act<T>(request: () => Promise<T>, accept: (result: T) => void) {
    const mine = ++actions.current.started;
    actions.current.pending++;
    const isHere = () => mounted.current && isCurrentSession();
    const isLatest = () => isHere() && mine === actions.current.started;
    setBusy(true);
    setActionError(null);
    setMessage('');
    try {
      const result = await request();
      if (isLatest()) accept(result);
    } catch (e) {
      if (isLatest()) setActionError(e);
    } finally {
      actions.current.pending--;
      if (isLatest()) {
        setBusy(false);
        setChange(null);
      }
      if (isHere() && actions.current.pending === 0) void lane.next();
    }
  }
  function submit(e: Event) {
    e.preventDefault();
    void act(
      () => addListenbrainzLink(token, expectedDid),
      (added) => {
        setLinks((current) => current && [...current.filter((item) => item.id !== added.id), added]);
        setToken('');
        setMessage('ListenBrainz connected.');
      },
    );
  }
  function lastfm() {
    void act(
      () => startLastfmLink(expectedDid),
      ({ authorizeUrl }) => window.location.assign(authorizeUrl),
    );
  }
  function remove(link: Link) {
    if (!window.confirm(`Disconnect ${serviceName(link.service)} account ${scrubDids(link.remoteUser)}?`)) return;
    void act(
      () => unlink(link.id, expectedDid),
      () => {
        setLinks((current) => current?.filter((item) => item.id !== link.id) ?? null);
        setMessage(`${serviceName(link.service)} disconnected.`);
      },
    );
  }
  function changeSetting(link: Link, patch: SettingsPatch) {
    setChange({ id: link.id, patch });
    void act(
      () => patchLink(link.id, patch, expectedDid),
      (updated) => {
        setLinks((current) => current?.map((item) => (item.id === updated.id ? updated : item)) ?? current);
        setMessage(`${serviceName(link.service)} sync settings updated.`);
      },
    );
  }

  return (
    <section aria-labelledby="page-title">
      <h1 id="page-title">Connected services</h1>
      <SettingsNav />
      {!canManage && <p role="status">Sign in again before changing connected services.</p>}
      {message && <p role="status">{message}</p>}
      {actionError && (
        <ActionError
          title="Connected services could not be updated."
          error={actionError}
          onDismiss={() => setActionError(null)}
        />
      )}
      {listError && (
        <ErrorState
          title="Connected services could not be loaded."
          error={listError}
          onRetry={() => void lane.next()}
        />
      )}
      {links === null ? (
        listError ? null : (
          <LoadingState label="Loading connected services…" />
        )
      ) : links.length === 0 ? (
        <EmptyState>No music services are connected.</EmptyState>
      ) : (
        <ul class="link-card-list">
          {links.map((link) => {
            const shown = change?.id === link.id ? change.patch : {};
            const name = serviceName(link.service);
            const status = syncStatus(link);
            const syncedAt = lastSynced(link);
            const backfill = link.sync?.backfill;
            const lastError = link.sync?.lastError ?? link.lastError;
            const holdMessage = link.sync?.holdReason ? holdWords(link.sync.holdReason, name) : undefined;
            const backfillError = backfill?.lastError ? errorWords(backfill.lastError, name, true) : undefined;
            const pullEnabled = shown.pullEnabled ?? link.sync?.pullEnabled ?? true;
            return (
              <li key={link.id} class="link-card">
                <div class="link-card-heading">
                  <div>
                    <h2>{name}</h2>
                    <p class="link-account">{scrubDids(link.remoteUser)}</p>
                  </div>
                  <span class="link-status-pill" data-status={status.value}>
                    {status.label}
                  </span>
                </div>
                <p class="link-last-synced">
                  <strong>Last synced</strong>{' '}
                  {syncedAt ? <time dateTime={syncedAt}>{formatLocalTime(syncedAt)}</time> : 'Not yet'}
                </p>
                {backfill?.state === 'running' ? (
                  <div class="link-backfill">
                    <p>
                      Sending history: {backfill.done.toLocaleString()} of {backfill.total.toLocaleString()}
                    </p>
                    <progress
                      aria-label="Sending history"
                      aria-valuemax={Math.max(backfill.total, 1)}
                      aria-valuenow={Math.min(backfill.done, Math.max(backfill.total, 1))}
                      aria-valuetext={`${backfill.done} of ${backfill.total} listens sent`}
                      class="link-progress"
                      max={Math.max(backfill.total, 1)}
                      value={Math.min(backfill.done, Math.max(backfill.total, 1))}
                    />
                  </div>
                ) : null}
                {link.sync?.needsReauth ? <p role="status">Reconnect your account to keep importing.</p> : null}
                {holdMessage ? <p class="link-error">{holdMessage}</p> : null}
                {backfillError ? <p class="link-error">{backfillError}</p> : null}
                {lastError ? <p class="link-error">{errorWords(lastError, name)}</p> : null}
                <fieldset class="link-settings" disabled={!canManage || busy}>
                  <legend>Sync settings</legend>
                  <label>
                    <input
                      checked={shown.forwardScrobbles ?? link.forwardScrobbles}
                      onChange={(event) =>
                        changeSetting(link, {
                          forwardScrobbles: (event.currentTarget as HTMLInputElement).checked,
                        })
                      }
                      type="checkbox"
                    />
                    Send scrobbles and loves
                  </label>
                  <label>
                    <input
                      checked={shown.forwardNowPlaying ?? link.forwardNowPlaying}
                      onChange={(event) =>
                        changeSetting(link, {
                          forwardNowPlaying: (event.currentTarget as HTMLInputElement).checked,
                        })
                      }
                      type="checkbox"
                    />
                    Send now playing
                  </label>
                  <label>
                    <input
                      checked={pullEnabled}
                      onChange={(event) =>
                        changeSetting(link, { pullEnabled: (event.currentTarget as HTMLInputElement).checked })
                      }
                      type="checkbox"
                    />
                    Bring in new scrobbles from {name}
                  </label>
                </fieldset>
                {link.service === 'lastfm' ? (
                  <p class="link-limit-note">
                    Last.fm accepts scrobbles from the last 14 days and doesn't support deleting them.
                  </p>
                ) : null}
                {canManage ? (
                  <button type="button" disabled={busy} onClick={() => remove(link)}>
                    Disconnect {name}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <section aria-labelledby="listenbrainz-title">
        <h2 id="listenbrainz-title">Connect ListenBrainz</h2>
        {canManage ? (
          <form onSubmit={submit}>
            <label for="listenbrainz-token">ListenBrainz user token</label>
            <input
              id="listenbrainz-token"
              type="password"
              autocomplete="off"
              value={token}
              onInput={(e) => setToken((e.currentTarget as HTMLInputElement).value)}
              required
            />
            <button type="submit" disabled={busy || !token}>
              Connect ListenBrainz
            </button>
          </form>
        ) : null}
      </section>
      <section aria-labelledby="lastfm-title">
        <h2 id="lastfm-title">Connect Last.fm</h2>
        {canManage ? (
          <button type="button" disabled={busy} onClick={lastfm}>
            Connect Last.fm
          </button>
        ) : null}
      </section>
    </section>
  );
}
