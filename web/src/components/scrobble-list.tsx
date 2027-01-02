// A list of scrobbles in server order (feed, history), keyed by AT URI.
//
// Text only: every value is rendered as a text node. The owner's own records
// can carry a delete control (with an inline confirmation) and the local
// state of an outbox operation on them; other people's records never do.

import type { Scrobble } from '@atmusic/core/api-types';
import { useState } from 'preact/hooks';
import type { LocalState } from '../outbox/overlay';
import { describeFailure, formatLocalTime } from './format';
import { isMbid, MusicBrainzLink, unambiguousMbid } from './musicbrainz-links';
import { OperationStatus } from './operation-status';
import { PrivatePart } from './session-gate';

export interface ListItem {
  scrobble: Scrobble;
  /** With the row's dueAt (see `withDueAt`) so a stopped publication is described as such. */
  local?: LocalState & { dueAt?: number | null };
}

export interface ScrobbleListProps {
  items: readonly ListItem[];
  label: string;
  /** Show the owner's verified handle with a profile link (feeds). */
  showActor?: boolean;
  /** Whether the viewer may delete this record (the signed-in owner, with publication). */
  canDelete?: (scrobble: Scrobble) => boolean;
  onDelete?: (scrobble: Scrobble) => Promise<void>;
}

export function ScrobbleList({ items, label, showActor = false, canDelete, onDelete }: ScrobbleListProps) {
  return (
    <ol class="scrobble-list listening-timeline" aria-label={label}>
      {items.map(({ scrobble, local }) => {
        const deletable = canDelete?.(scrobble) && !(local?.kind === 'scrobble_delete' && local.state !== 'failed');
        return (
          <li key={scrobble.uri} data-uri={scrobble.uri}>
            <ScrobbleText scrobble={scrobble} showActor={showActor} />
            {local !== undefined || deletable ? (
              <PrivatePart>
                {local !== undefined ? <OperationStatus op={local} /> : null}
                {onDelete !== undefined && deletable ? <DeleteControl scrobble={scrobble} onDelete={onDelete} /> : null}
              </PrivatePart>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

export function ScrobbleText({
  scrobble,
  showActor = false,
}: {
  scrobble: Pick<Scrobble, 'artist' | 'track' | 'listenedAt' | 'did'> &
    Partial<
      Pick<Scrobble, 'album' | 'durationSeconds' | 'recordingMbid' | 'artistMbids' | 'releaseMbid' | 'musicbrainz'>
    > & {
      handle?: string | null;
    };
  showActor?: boolean;
}) {
  const durationSeconds = scrobble.durationSeconds ?? scrobble.musicbrainz?.durationSeconds;
  return (
    <div class="scrobble-row">
      <div class="scrobble-time">
        <time dateTime={scrobble.listenedAt}>{formatLocalTime(scrobble.listenedAt)}</time>
      </div>
      <div class="scrobble-copy">
        <span class="track">
          <MusicBrainzLink
            kind="recording"
            mbid={isMbid(scrobble.recordingMbid) ? scrobble.recordingMbid : scrobble.musicbrainz?.recordingMbid}
          >
            {scrobble.track}
          </MusicBrainzLink>
        </span>
        <span class="scrobble-artist">
          <span class="visually-hidden">{' by '}</span>
          <span class="artist">
            <MusicBrainzLink
              kind="artist"
              mbid={unambiguousMbid(scrobble.artistMbids) ?? unambiguousMbid(scrobble.musicbrainz?.artistMbids)}
            >
              {scrobble.artist}
            </MusicBrainzLink>
          </span>
        </span>
        {scrobble.album !== undefined || scrobble.musicbrainz?.releaseTitle !== undefined ? (
          <span class={scrobble.album === undefined ? 'album album-muted' : 'album'}>
            <span class="visually-hidden">{' from '}</span>
            {scrobble.album !== undefined ? (
              <MusicBrainzLink
                kind="release"
                mbid={isMbid(scrobble.releaseMbid) ? scrobble.releaseMbid : scrobble.musicbrainz?.releaseMbid}
              >
                {scrobble.album}
              </MusicBrainzLink>
            ) : (
              <span title="From MusicBrainz">
                <MusicBrainzLink kind="release" mbid={scrobble.musicbrainz?.releaseMbid}>
                  {scrobble.musicbrainz?.releaseTitle}
                </MusicBrainzLink>
              </span>
            )}
          </span>
        ) : null}
        {showActor ? (
          <a href={`/u/${scrobble.did}`} class="actor">
            {scrobble.handle ? `@${scrobble.handle}` : 'Unknown account'}
          </a>
        ) : null}
      </div>
      {durationSeconds !== undefined ? <span class="scrobble-duration">{formatDuration(durationSeconds)}</span> : null}
    </div>
  );
}

function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes}:${String(remainder).padStart(2, '0')}`;
}

function DeleteControl({ scrobble, onDelete }: { scrobble: Scrobble; onDelete: (s: Scrobble) => Promise<void> }) {
  const [phase, setPhase] = useState<'idle' | 'confirm' | 'sending'>('idle');
  const [error, setError] = useState<string | null>(null);
  const name = `“${scrobble.track}” by ${scrobble.artist}`;
  if (phase === 'idle') {
    return (
      <>
        {error ? <p role="alert">{error}</p> : null}
        <button
          type="button"
          class="delete"
          aria-label={`Delete ${name}`}
          onClick={() => {
            setError(null);
            setPhase('confirm');
          }}
        >
          Delete
        </button>
      </>
    );
  }
  return (
    <fieldset class="confirm" aria-label={`Confirm deleting ${name}`}>
      <p>
        Delete {name} from your PDS? It disappears from your view now and from public views once the index verifies the
        deletion.
      </p>
      <div class="actions">
        <button
          type="button"
          disabled={phase === 'sending'}
          onClick={() => {
            setPhase('sending');
            onDelete(scrobble)
              .catch((failure: unknown) => setError(describeFailure(failure)))
              .finally(() => setPhase('idle'));
          }}
        >
          Confirm delete
        </button>
        <button type="button" disabled={phase === 'sending'} onClick={() => setPhase('idle')}>
          Cancel
        </button>
      </div>
    </fieldset>
  );
}
