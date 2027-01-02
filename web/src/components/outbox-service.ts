import type { Did } from '@atmusic/core/api-types';
import { followRkey } from '@atmusic/core/record-key';
import { refusedByHeaders } from '../api/refused';
import { createWriteIntent, getOperation, type ServerOperation, type WriteIntent, writes } from '../api/writes';
import type { OutboxOperation } from '../outbox/overlay';
import type { Session } from '../session/client';
import { sessionClient, sessionFetch } from '../session/client';
import { mayRead, notBefore, RefreshLane } from './refresh-lane';

type Listener = () => void;
function localKind(kind: ServerOperation['kind']): OutboxOperation['kind'] {
  return (
    {
      'scrobble.create': 'scrobble_create',
      'scrobble.delete': 'scrobble_delete',
      'follow.put': 'follow_create',
      'follow.delete': 'follow_delete',
      'settings.put': 'settings_put',
      'love.put': 'settings_put',
      'love.delete': 'settings_delete',
    } as const
  )[kind] as OutboxOperation['kind'];
}

const storageKey = (did: Did) => `atmusic:server-operations:${did}`;
/** The latest removal of each account's rows. */
const removals = new Map<Did, object>();

/** Deletes the stored rows of an account. A service that is already open stores none of them again. */
export function forgetOperations(did: Did): void {
  removals.set(did, {});
  try {
    sessionStorage.removeItem(storageKey(did));
  } catch {
    /* sessionStorage may be unavailable */
  }
}

export class OutboxService {
  readonly did: Did;
  readonly prefix: string;
  readonly session: Session;
  #rows: OutboxOperation[] = [];
  /** What each subscriber does when a refresh starts. */
  #listeners = new Map<Listener, Listener>();
  #controllers = new Set<AbortController>();
  #sequence = 0;
  #stopped = false;
  // Screens come and go while the service stays, so the service owns the overlap guard.
  #refreshes = new RefreshLane(() => this.#readOperations());
  readonly #removal: object | undefined;
  #pendingScrobble: { body: string; intent: WriteIntent } | null = null;

  constructor(session: Session, prefix: string) {
    this.session = session;
    this.did = session.did;
    this.prefix = prefix;
    this.#removal = removals.get(this.did);
    try {
      const saved = sessionStorage.getItem(storageKey(this.did));
      if (saved) {
        const rows = JSON.parse(saved) as OutboxOperation[];
        if (Array.isArray(rows)) {
          this.#rows = rows.filter((row) => row.did === this.did);
          this.#sequence = this.#rows.reduce((max, row) => Math.max(max, row.seq), 0);
        }
      }
    } catch {
      /* browser storage is an optimization; server operation state remains authoritative */
    }
  }
  async list(): Promise<OutboxOperation[]> {
    return [...this.#rows].sort((a, b) => a.seq - b.seq);
  }
  /** `listener` hears of changed rows, and `onRefresh` of every refresh that starts. */
  subscribe(listener: Listener, onRefresh: Listener = () => {}): () => void {
    this.#listeners.set(listener, onRefresh);
    return () => {
      this.#listeners.delete(listener);
      // Nobody is left to hear a queued refresh. One in flight still serves a remount.
      if (this.#listeners.size === 0) this.#refreshes.cancel();
    };
  }
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#refreshes.cancel();
    for (const controller of this.#controllers) controller.abort();
    this.#controllers.clear();
  }

  async scrobble(
    input: Record<string, unknown>,
  ): Promise<{ ok: true; op: OutboxOperation } | { ok: false; reason: { field: string; message: string } }> {
    const body = JSON.stringify(input);
    if (this.#pendingScrobble?.body !== body) this.#pendingScrobble = { body, intent: createWriteIntent(this.did) };
    const intent = this.#pendingScrobble.intent;
    const accepted = await writes.scrobble(input, intent, this.did);
    this.#pendingScrobble = null;
    const op = this.#add(accepted.operation, {
      artist: input.artist,
      track: input.track,
      album: input.album,
      ...input,
    });
    return { ok: true, op };
  }
  async deleteScrobble(uri: string): Promise<OutboxOperation> {
    const accepted = await writes.deleteScrobble(uri, undefined, this.did);
    return this.#add(accepted.operation, undefined, undefined, uri);
  }
  async follow(subject: Did): Promise<OutboxOperation> {
    const accepted = await writes.follow(subject, undefined, this.did);
    return this.#add(accepted.operation, undefined, subject);
  }
  async unfollow(subject: Did): Promise<OutboxOperation> {
    const accepted = await writes.unfollow(subject, undefined, this.did);
    const rkey = await followRkey(subject);
    return this.#add(accepted.operation, undefined, subject, `at://${this.did}/${this.prefix}.follow/${rkey}`);
  }
  async disconnect(): Promise<OutboxOperation> {
    const accepted = await writes.indexing('disabled', undefined, this.did);
    return this.#add(
      accepted.operation,
      { indexing: 'disabled' },
      undefined,
      `at://${this.did}/${this.prefix}.settings/self`,
    );
  }
  async reconnect(): Promise<OutboxOperation> {
    const accepted = await writes.indexing('enabled', undefined, this.did);
    return this.#add(
      accepted.operation,
      { indexing: 'enabled' },
      undefined,
      `at://${this.did}/${this.prefix}.settings/self`,
    );
  }

  /** Whether the server told the next refresh to wait. */
  get paused(): boolean {
    return this.#refreshes.paused;
  }

  /** Joins the refresh in flight; `returned` asks for one that started since the user came back. */
  refresh(returned = false): Promise<void> {
    return returned ? this.#refreshes.catchUp() : this.#refreshes.poll();
  }

  /** Answers with the latest `notBefore` of its requests. */
  async #readOperations(): Promise<number | null> {
    if (this.#stopped || !this.#isCurrent()) return null;
    for (const onRefresh of this.#listeners.values()) onRefresh();
    const refusals: number[] = [];
    const noteRefusal = (error: unknown) => {
      const until = notBefore(error);
      if (until !== null) refusals.push(until);
    };
    const before = new Map(this.#rows.map((row) => [row.id, this.#refreshKey(row)]));
    const pending = this.#rows.filter(
      (row) => row.state === 'queued' || row.state === 'running' || row.state === 'published',
    );
    await Promise.all(
      pending.map(async (row) => {
        const controller = new AbortController();
        this.#controllers.add(controller);
        try {
          const server = await getOperation(row.id, this.did, controller.signal);
          if (!this.#isCurrent()) return;
          if (server.state === 'failed' || server.state === 'blocked' || server.state === 'cancelled') {
            row.state = 'failed';
            row.failureCode = server.error ?? server.state;
          } else if (server.state === 'succeeded') {
            row.state = 'published';
            if (server.uri) row.uri = server.uri;
            if (
              row.kind === 'settings_put' &&
              (row.record?.indexing === 'disabled' || row.record?.indexing === 'enabled')
            ) {
              // Settings markers are hidden from record status while an
              // account is suppressed, and can be unknown during a fresh
              // snapshot after re-enable. A succeeded server operation is
              // the completion signal for these settings writes.
              row.state = 'indexed';
              row.dueAt = null;
            } else if (row.uri && mayRead() && refusals.length === 0) {
              try {
                const status = await sessionFetch(`/api/v1/records/status?uri=${encodeURIComponent(row.uri)}`, {
                  credentials: 'same-origin',
                  cache: 'no-store',
                  signal: controller.signal,
                });
                if (status.ok) {
                  const record = (await status.json()) as { state: string; reason?: string };
                  if (!this.#isCurrent()) return;
                  if (
                    row.kind === 'scrobble_delete' || row.kind === 'follow_delete' || row.kind === 'settings_delete'
                      ? record.state === 'absent'
                      : record.state === 'indexed'
                  ) {
                    row.state = 'indexed';
                    row.dueAt = null;
                  } else if (record.state === 'excluded') {
                    row.state = 'failed';
                    row.failureCode = 'record_excluded';
                    row.reason = record.reason;
                    row.dueAt = null;
                  }
                } else noteRefusal(refusedByHeaders('Record status request failed', status));
              } catch {
                /* keep published while the index catches up */
              }
            }
          }
        } catch (error) {
          // A failed poll leaves the last server state visible.
          noteRefusal(error);
        } finally {
          this.#controllers.delete(controller);
        }
      }),
    );
    const changed = this.#rows.filter((row) => before.get(row.id) !== this.#refreshKey(row));
    if (changed.length > 0) {
      for (const row of changed) row.updatedAt = Date.now();
      this.#persist();
      this.#notify();
    }
    return refusals.length === 0 ? null : Math.max(...refusals);
  }

  /** Whether the session this outbox was opened in is still signed in. */
  #isCurrent(): boolean {
    return sessionClient().current()?.csrfToken === this.session.csrfToken;
  }

  #refreshKey(row: OutboxOperation): string {
    return JSON.stringify([row.state, row.uri, row.failureCode, row.reason, row.dueAt]);
  }

  #add(server: ServerOperation, record?: Record<string, unknown>, subject?: Did, uri?: string): OutboxOperation {
    const existing = this.#rows.find((row) => row.id === server.id);
    if (existing) return existing;
    const kind = localKind(server.kind);
    const collection = kind.startsWith('scrobble') ? 'scrobble' : kind.startsWith('follow') ? 'follow' : 'settings';
    const row: OutboxOperation = {
      id: server.id,
      did: this.did,
      kind,
      uri: server.uri ?? uri ?? `at://${this.did}/${this.prefix}.${collection}/${server.id}`,
      ...(record ? { record } : {}),
      ...(subject ? { subject } : {}),
      state: server.state === 'succeeded' ? 'published' : server.state === 'failed' ? 'failed' : 'queued',
      ...(server.error ? { failureCode: server.error } : {}),
      seq: ++this.#sequence,
      dueAt: Date.now() + 2_000,
      attempts: server.attempts,
      notified: true,
      polls: 0,
      createdAt: Date.parse(server.createdAt),
      updatedAt: Date.parse(server.updatedAt),
    };
    this.#rows.push(row);
    this.#persist();
    this.#notify();
    return row;
  }
  #persist(): void {
    if (removals.get(this.did) !== this.#removal) return;
    try {
      sessionStorage.setItem(storageKey(this.did), JSON.stringify(this.#rows.slice(-100)));
    } catch {
      /* sessionStorage may be unavailable */
    }
  }
  #notify(): void {
    for (const listener of this.#listeners.keys()) listener();
  }
}
