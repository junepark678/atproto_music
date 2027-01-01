import type { Did } from '@atmusic/core/api-types';
import { forgetWriteIntents } from '../api/writes';
import { forgetOperations } from '../components/outbox-service';
import { forgetStoredDraft } from '../state/store';

/** Deletes what this tab has stored for an account. What is in memory goes with its session. */
export function forgetAccount(did: Did): void {
  forgetOperations(did);
  forgetWriteIntents(did);
  forgetStoredDraft(did);
}
