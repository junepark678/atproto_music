import { type Deferred, deferred } from '../deferred';
import { sessionClient } from '../session/client';

/** Whether a read may start: the tab is in sight, and no check of its session is out or has failed. */
export const mayRead = () => !document.hidden && sessionClient().confirmed.peek();

/**
 * One lifecycle for a polled read: at most one read in flight, at most one
 * waiting behind it, and none started while `mayRead()` says no. The screen
 * calls `catchUp()` when that may have changed, which also settles whatever
 * waited (see useCatchUp).
 */
export class RefreshLane {
  #read: () => Promise<void>;
  #running: Promise<void> | null = null;
  #waiting: Deferred<void> | null = null;
  /** The session client's epoch when the latest read started. */
  #epoch: number | null = null;

  constructor(read: () => Promise<void>) {
    this.#read = read;
  }

  /** Joins the read in flight, or asks for one. */
  poll(): Promise<void> {
    return this.#running ?? this.next();
  }

  /** Settles with the first read that starts after this call. */
  next(): Promise<void> {
    this.#waiting ??= deferred();
    const { promise } = this.#waiting;
    this.#advance();
    return promise;
  }

  /** Starts the waiting read, and asks for one if none has started since the user came back. */
  catchUp(): Promise<void> {
    if (this.#epoch !== sessionClient().epoch.peek()) return this.next();
    this.#advance();
    return this.#running ?? Promise.resolve();
  }

  /** Forgets the waiting read, so none starts after its owner has gone. */
  cancel(): void {
    this.#waiting?.resolve();
    this.#waiting = null;
  }

  #advance(): void {
    const asked = this.#waiting;
    if (asked === null || this.#running !== null || !mayRead()) return;
    this.#waiting = null;
    this.#epoch = sessionClient().epoch.peek();
    const run = this.#read().finally(() => {
      this.#running = null;
      this.#advance();
    });
    this.#running = run;
    run.then(asked.resolve, asked.reject);
  }
}
