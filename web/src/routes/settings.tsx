// /settings (M7.2.1 logout_ui, M7.2.3; ADR 0004 §5.1 step 6, §5.3, A9, A10).
//
// - Session: the signed-in identity, when the session ends at the latest
//   the server-provided expiry and sign-out, which ends the cookie session.
// - Export: a download of the public `GET /api/v1/users/{did}/export`
//   attachment, saved as music-export.json.
// - Disconnect / reconnect: a confirmed disconnect sends the signed opt-out
//   record `<prefix>.settings/self {indexing: "disabled"}` through the server;
//   reconnect writes `indexing: "enabled"`. The confirmation offers the export
//   first and says plainly that the PDS records and the opt-out record stay
//   public. Nothing here claims an erasure.

import type { Did, RecordStatus } from '@atmusic/core/api-types';
import { collectionsFor } from '@atmusic/core/namespace';
import { useEffect, useState } from 'preact/hooks';
import { getAccount, setShareNowPlaying } from '../api/account';
import { describeFailure, formatLocalTimeMs } from '../components/format';
import { OperationStatus } from '../components/operation-status';
import type { OutboxService } from '../components/outbox-service';
import { useServices } from '../components/services';
import { useSessionHandle } from '../components/session-identity';
import { SettingsNav } from '../components/settings-nav';
import { ErrorState, LoadingState, SignInPrompt } from '../components/state-views';
import { useOutbox, useOutboxOps } from '../components/use-outbox';
import type { OutboxOperation } from '../outbox/overlay';
import { useAppState } from '../state/store';
import { detectedTimeZone, setTimeZonePreference, supportedTimeZones, timeZonePreference } from '../state/time-zone';

export const EXPORT_FILENAME = 'music-export.json';

export default function Settings() {
  const state = useAppState();
  const session = state.session.value;
  const [signedOut, setSignedOut] = useState(false);
  useSessionHandle();
  useEffect(() => {
    if (session !== null) setSignedOut(false);
  }, [session]);

  return (
    <section aria-labelledby="page-title">
      <h1 id="page-title">Settings</h1>
      <SettingsNav />
      {signedOut && session === null ? (
        <p role="status" data-state="signed-out">
          You have signed out. This browser no longer holds your server session.
        </p>
      ) : null}
      {session === null ? (
        <SignInPrompt>Sign in to manage your settings.</SignInPrompt>
      ) : (
        <SignedInSettings did={session.did} onSignedOut={() => setSignedOut(true)} />
      )}
      <TimeZoneSection />
    </section>
  );
}

export function TimeZoneSection() {
  return (
    <section aria-labelledby="time-zone-title">
      <h2 id="time-zone-title">Time zone</h2>
      <div class="field">
        <label for="time-zone">Display time zone</label>
        <select
          id="time-zone"
          aria-describedby="time-zone-hint"
          value={timeZonePreference.value}
          onChange={(event) => setTimeZonePreference(event.currentTarget.value)}
        >
          <option value="auto">Automatic (browser: {detectedTimeZone()})</option>
          {supportedTimeZones().map((zone) => (
            <option value={zone} key={zone}>
              {zone}
            </option>
          ))}
        </select>
        <span class="field-hint" id="time-zone-hint">
          Times across the app are shown in this zone. Saved in this browser only.
        </span>
      </div>
      <p role="status">Example: {formatLocalTimeMs(Date.now(), { zone: true })}</p>
    </section>
  );
}

function SignedInSettings({ did, onSignedOut }: { did: Did; onSignedOut(): void }) {
  const state = useAppState();
  const outboxState = useOutbox();
  return (
    <>
      <AccountSection key={did} did={did} onSignedOut={onSignedOut} />
      <section aria-labelledby="export-title">
        <h2 id="export-title">Your data</h2>
        <p>
          The export holds the public scrobbles and follows this index has for your account, as JSON. It is a copy of
          indexed public records, not an archive of your PDS.
        </p>
        <ExportLink href={state.api.exportUrl(did)} />
      </section>
      {outboxState.status === 'ready' ? <IndexingSection outbox={outboxState.outbox} /> : null}
      {outboxState.status === 'loading' ? <LoadingState label="Opening your outbox…" /> : null}
      {outboxState.status === 'error' ? (
        <ErrorState title="Your outbox could not be opened." error={outboxState.error} />
      ) : null}
    </>
  );
}

function ExportLink({ href }: { href: string }) {
  return (
    <p>
      <a href={href} download={EXPORT_FILENAME} class="export-link">
        Download your data ({EXPORT_FILENAME})
      </a>
    </p>
  );
}

function AccountSection({ did, onSignedOut }: { did: Did; onSignedOut(): void }) {
  const state = useAppState();
  const services = useServices();
  const [expiry, setExpiry] = useState<{ sessionEndsAtMs: number | null } | null | 'loading'>('loading');
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [shareNowPlaying, setShareNowPlayingState] = useState<boolean | null>(null);
  const [savingShare, setSavingShare] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const handle = state.handle.value;

  useEffect(() => {
    let live = true;
    getAccount(did).then(
      (account) => {
        if (live) setShareNowPlayingState(account.shareNowPlaying);
      },
      () => {
        if (live) setShareError('Sharing settings could not be loaded.');
      },
    );
    return () => {
      live = false;
    };
  }, [did]);

  const toggleSharing = async (enabled: boolean) => {
    setSavingShare(true);
    setShareError(null);
    try {
      const result = await setShareNowPlaying(enabled, did);
      setShareNowPlayingState(result.shareNowPlaying);
    } catch (error) {
      setShareError(`Your sharing setting could not be saved. ${describeFailure(error)}`);
    } finally {
      setSavingShare(false);
    }
  };

  useEffect(() => {
    let live = true;
    services
      .session()
      .then((port) => port.expiry())
      .then(
        (value) => {
          if (live) setExpiry(value);
        },
        () => {
          if (live) setExpiry(null);
        },
      );
    return () => {
      live = false;
    };
  }, [services, did]);

  const signOut = async () => {
    setSigningOut(true);
    setSignOutError(null);
    try {
      const port = await services.session();
      await port.signOut();
      // Another account may have signed in meanwhile, and the open outbox is then its own.
      if (state.session.value !== null) return;
      onSignedOut();
      await services.closeOutbox();
    } catch (error) {
      setSignOutError(describeFailure(error));
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <section aria-labelledby="account-title">
      <h2 id="account-title">Account</h2>
      <p>Signed in as {handle ? <span class="handle">@{handle}</span> : 'your account'}</p>
      <label class="share-now-playing">
        <input
          type="checkbox"
          checked={shareNowPlaying ?? false}
          disabled={shareNowPlaying === null || savingShare}
          onChange={(event) => void toggleSharing((event.currentTarget as HTMLInputElement).checked)}
        />{' '}
        Share what I'm playing now
      </label>
      <p class="field-hint">Others can see your current track on your profile. Your scrobbles aren't affected.</p>
      {shareError ? <p role="alert">{shareError}</p> : null}
      <p data-session-expiry>
        {expiry === 'loading'
          ? 'Checking when your session ends…'
          : expiry?.sessionEndsAtMs != null
            ? `Your session ends no later than ${formatLocalTimeMs(expiry.sessionEndsAtMs, { zone: true })}; you will then need to sign in again.`
            : 'Your session lasts at most 14 days from when you signed in; you will then need to sign in again.'}
      </p>
      {signOutError ? <p role="alert">Sign out did not complete. {signOutError}</p> : null}
      <button type="button" onClick={signOut} disabled={signingOut}>
        {signingOut ? 'Signing out…' : 'Sign out'}
      </button>
    </section>
  );
}

type IndexingRead = { kind: 'loading' } | { kind: 'ready'; status: RecordStatus } | { kind: 'error'; error: unknown };

function latestSettingsOp(ops: readonly OutboxOperation[] | null): OutboxOperation | null {
  if (ops === null) return null;
  const settings = ops.filter((op) => op.kind === 'settings_put' || op.kind === 'settings_delete');
  return settings.at(-1) ?? null;
}

export function IndexingSection({ outbox }: { outbox: OutboxService }) {
  const state = useAppState();
  const ops = useOutboxOps(outbox);
  const [read, setRead] = useState<IndexingRead>({ kind: 'loading' });
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const settingsUri = `at://${outbox.did}/${collectionsFor(outbox.prefix).settings}/self`;
  const latest = latestSettingsOp(ops);
  const settledId = latest !== null && (latest.state === 'indexed' || latest.state === 'failed') ? latest.id : null;

  useEffect(() => {
    let live = true;
    state.api.recordStatus(settingsUri).then(
      (status) => {
        if (live) setRead({ kind: 'ready', status });
      },
      (error: unknown) => {
        if (live) setRead({ kind: 'error', error });
      },
    );
    return () => {
      live = false;
    };
  }, [state, settingsUri, settledId]);

  // While the newest intent is moving only its status shows; once the index
  // confirmed it, it decides; otherwise (none, or failed) the index's answer.
  const pending =
    latest !== null &&
    (latest.state === 'queued' ||
      latest.state === 'running' ||
      (latest.state === 'published' && latest.dueAt !== null));
  const intended =
    latest !== null && latest.state === 'indexed'
      ? latest.kind === 'settings_put' && latest.record?.indexing === 'disabled'
        ? 'disconnected'
        : 'connected'
      : null;
  const indexed =
    read.kind === 'ready' ? (read.status.indexing.state === 'suppressed' ? 'disconnected' : 'connected') : null;
  const current = pending ? null : (intended ?? indexed);

  const run = async (write: () => Promise<unknown>) => {
    setSending(true);
    setWriteError(null);
    try {
      await write();
      setConfirming(false);
    } catch (error) {
      setWriteError(describeFailure(error));
    } finally {
      setSending(false);
    }
  };

  return (
    <section aria-labelledby="indexing-title">
      <h2 id="indexing-title">Indexing</h2>
      {writeError ? <p role="alert">{writeError}</p> : null}
      {read.kind === 'loading' && intended === null ? <LoadingState label="Checking your indexing setting…" /> : null}
      {read.kind === 'error' && intended === null ? (
        <ErrorState title="Your indexing setting could not be checked." error={read.error} />
      ) : null}
      {latest !== null ? (
        <p class="settings-op" data-op-id={latest.id}>
          {latest.kind === 'settings_put' && latest.record?.indexing === 'disabled' ? 'Disconnect: ' : 'Reconnect: '}
          <OperationStatus
            op={{
              ...latest,
              settingsIndexing:
                latest.kind === 'settings_put' &&
                (latest.record?.indexing === 'disabled' || latest.record?.indexing === 'enabled')
                  ? latest.record.indexing
                  : undefined,
            }}
          />
        </p>
      ) : null}
      {current === 'disconnected' ? (
        <>
          <p data-indexing="disabled">
            Indexing is turned off for your account: your public opt-out record tells this AppView not to index it.
          </p>
          <p>
            Reconnecting changes that public record to <code>indexing: "enabled"</code>. The index then reads your
            repository again from its signed state.
          </p>
          <button type="button" disabled={sending} onClick={() => run(() => outbox.reconnect())}>
            Reconnect
          </button>
        </>
      ) : null}
      {current === 'connected' && !confirming ? (
        <>
          <p data-indexing="enabled">Indexing is enabled; new public music records can be indexed by this AppView.</p>
          <button type="button" onClick={() => setConfirming(true)}>
            Disconnect…
          </button>
        </>
      ) : null}
      {current === 'connected' && confirming ? (
        <fieldset class="confirm" data-confirm="disconnect">
          <legend>Disconnect from this AppView?</legend>
          <p>You may want to download your data first:</p>
          <ExportLink href={state.api.exportUrl(outbox.did)} />
          <p>
            Disconnecting publishes an opt-out record (<code>settings/self</code> with <code>indexing: "disabled"</code>
            ) in your own repository. Once the index verifies it, this AppView stops showing your scrobbles, follows and
            statistics.
          </p>
          <p>
            Your scrobbles and follows remain in your PDS as public records. Nothing is taken out of your PDS, and other
            apps can still read them.
          </p>
          <p>
            The opt-out record is public too: anyone can see that you opted out. It stays in your repository until you
            reconnect.
          </p>
          <div class="actions">
            <button type="button" disabled={sending} onClick={() => run(() => outbox.disconnect())}>
              Confirm disconnect
            </button>
            <button type="button" disabled={sending} onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
        </fieldset>
      ) : null}
    </section>
  );
}
