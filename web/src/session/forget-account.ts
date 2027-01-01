import type { Did } from '@atmusic/core/api-types';
import { forgetWriteIntents } from '../api/writes';
import { forgetOperations } from '../components/outbox-service';
import { sessionClient } from './client';

/** Deletes what this tab has stored for an account beside its draft, which goes with the session. */
export function forgetAccount(did: Did): void {
  forgetOperations(did);
  // These name no account. A tab that another account has taken over needs its own.
  if ((sessionClient().current()?.did ?? did) === did) forgetWriteIntents();
}
