import type { Did } from '@atmusic/core/api-types';
import { sessionClient, sessionFetch } from '../session/client';
import { refused, refusedByHeaders } from './refused';

export interface ServerOperation {
  id: string;
  kind:
    | 'scrobble.create'
    | 'scrobble.delete'
    | 'follow.put'
    | 'follow.delete'
    | 'settings.put'
    | 'love.put'
    | 'love.delete';
  origin: 'web' | 'lastfm' | 'listenbrainz' | 'import';
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'blocked' | 'cancelled';
  attempts: number;
  uri?: string;
  cid?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}
export interface Accepted {
  operation: ServerOperation;
}

const kinds = new Set([
  'scrobble.create',
  'scrobble.delete',
  'follow.put',
  'follow.delete',
  'settings.put',
  'love.put',
  'love.delete',
]);
const origins = new Set(['web', 'lastfm', 'listenbrainz', 'import']);
const states = new Set(['queued', 'running', 'succeeded', 'failed', 'blocked', 'cancelled']);
function decodeOperation(value: unknown): ServerOperation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid operation response');
  const op = value as Record<string, unknown>;
  const keys = new Set(['id', 'kind', 'origin', 'state', 'attempts', 'uri', 'cid', 'error', 'createdAt', 'updatedAt']);
  if (
    Object.keys(op).some((key) => !keys.has(key)) ||
    typeof op.id !== 'string' ||
    !kinds.has(String(op.kind)) ||
    !origins.has(String(op.origin)) ||
    !states.has(String(op.state)) ||
    !Number.isInteger(op.attempts) ||
    typeof op.createdAt !== 'string' ||
    typeof op.updatedAt !== 'string'
  )
    throw new Error('Invalid operation response');
  for (const key of ['uri', 'cid', 'error'])
    if (op[key] !== undefined && typeof op[key] !== 'string') throw new Error('Invalid operation response');
  return op as unknown as ServerOperation;
}
function decodeAccepted(value: unknown): Accepted {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !('operation' in value)
  )
    throw new Error('Invalid accepted response');
  return { operation: decodeOperation((value as { operation: unknown }).operation) };
}

export interface WriteIntent {
  readonly key: string;
}
const storageKey = 'atmusic:write-intent:';
/** No DID contains a slash, so no account's prefix is the start of another's. */
const accountKey = (did: Did) => `${storageKey}${did}/`;
export function createWriteIntent(did: Did, id: string = crypto.randomUUID()): WriteIntent {
  const slot = `${accountKey(did)}${id}`;
  const key = sessionStorage.getItem(slot) ?? crypto.randomUUID();
  sessionStorage.setItem(slot, key);
  return { key };
}

async function send(
  path: string,
  method: 'POST' | 'PUT' | 'DELETE',
  expectedDid: Did,
  body?: unknown,
  intent = createWriteIntent(expectedDid),
): Promise<Accepted> {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'Idempotency-Key': intent.key };
  const response = await sessionClient().mutate(
    path,
    {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    expectedDid,
  );
  if (!response.ok) {
    if (response.status === 409) removeIntent(intent);
    throw await refused(path, response);
  }
  removeIntent(intent);
  return decodeAccepted(await response.json());
}

function removeIntent(intent: WriteIntent): void {
  for (let index = 0; index < sessionStorage.length; index++) {
    const slot = sessionStorage.key(index);
    if (slot?.startsWith(storageKey) && sessionStorage.getItem(slot) === intent.key) {
      sessionStorage.removeItem(slot);
      break;
    }
  }
}

/**
 * A key that outlived its action would repeat the answer that action got. Keys
 * from before they named an account go with any account: nothing reads them.
 */
export function forgetWriteIntents(did: Did): void {
  const prefix = accountKey(did);
  const unnamed = (slot: string) => slot.startsWith(storageKey) && !slot.startsWith(`${storageKey}did:`);
  try {
    for (const slot of Object.keys(sessionStorage))
      if (slot.startsWith(prefix) || unnamed(slot)) sessionStorage.removeItem(slot);
  } catch {
    /* sessionStorage may be unavailable */
  }
}

export const writes = {
  scrobble: (body: unknown, intent: WriteIntent | undefined, expectedDid: Did) =>
    send('/api/v1/scrobbles', 'POST', expectedDid, body, intent),
  deleteScrobble: (id: string, intent: WriteIntent | undefined, expectedDid: Did) =>
    send(
      `/api/v1/scrobbles/${encodeURIComponent(id)}`,
      'DELETE',
      expectedDid,
      undefined,
      intent ?? createWriteIntent(expectedDid, `delete:${encodeURIComponent(id)}`),
    ),
  follow: (did: string, intent: WriteIntent | undefined, expectedDid: Did) =>
    send(
      `/api/v1/follows/${encodeURIComponent(did)}`,
      'PUT',
      expectedDid,
      undefined,
      intent ?? createWriteIntent(expectedDid, `follow:${did}`),
    ),
  unfollow: (did: string, intent: WriteIntent | undefined, expectedDid: Did) =>
    send(
      `/api/v1/follows/${encodeURIComponent(did)}`,
      'DELETE',
      expectedDid,
      undefined,
      intent ?? createWriteIntent(expectedDid, `unfollow:${did}`),
    ),
  indexing: (indexing: 'enabled' | 'disabled', intent: WriteIntent | undefined, expectedDid: Did) =>
    send(
      '/api/v1/account/indexing',
      'PUT',
      expectedDid,
      { indexing },
      intent ?? createWriteIntent(expectedDid, `indexing:${indexing}`),
    ),
};

export async function getOperation(id: string, did: Did, signal?: AbortSignal): Promise<ServerOperation> {
  const response = await sessionFetch(
    `/api/v1/operations/${encodeURIComponent(id)}`,
    { cache: 'no-store', signal },
    did,
  );
  if (!response.ok) throw refusedByHeaders('Operation request failed', response);
  return decodeOperation(await response.json());
}
