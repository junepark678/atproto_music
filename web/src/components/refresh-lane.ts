import { isApiFailure } from '../api/client';
import { RefusedError } from '../api/refused';
import { type Deferred, deferred } from '../deferred';
import { sessionClient } from '../session/client';

/** Whether a read may start: the tab is in sight, and no check of its session is out or has failed. */
export const mayRead = () => !document.hidden && sessionClient().confirmed.peek();

/** When the read that failed like this may be repeated (see retryTime). Null when it was not refused. */
export const notBefore = (error: unknown): number | null =>
  isApiFailure(error) || error instanceof RefusedError ? error.notBefore : null;

/** The longest delay a browser timer can hold. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * One lifecycle for a polled read: at most one read in flight, and none
 * started while `mayRead()` says no. The screen calls `catchUp()` when that
 * may have changed, which also settles whatever waited (see useCatchUp).
 *
 * A read answers with its `notBefore`. The lane's own reads wait for that
 * time, and a refused one is asked for again then. A person's read does not
 * wait, and leaves what the lane had planned as it was.
 */
export class RefreshLane {
  #read: () => Promise<number | null>;
  #running: Promise<void> | null = null;
  /** The waiting read that a person asked for. */
  #person: Deferred<void> | null = null;
  /** The waiting read of the lane's own, which keeps to `#notBefore`. */
  #own: Deferred<void> | null = null;
  #notBefore = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** False once the owner has gone, until it asks again. */
  #wanted = false;
  /** The session client's epoch when the latest read started. */
  #epoch: number | null = null;

  constructor(read: () => Promise<number | null>) {
    this.#read = read;
  }

  /** Whether a refusal keeps the lane's own reads back. */
  get paused(): boolean {
    return performance.now() < this.#notBefore;
  }

  /** Joins the read in flight, or asks for one. */
  poll(): Promise<void> {
    this.#wanted = true;
    if (this.#running !== null) return this.#running;
    this.#own ??= deferred();
    const { promise } = this.#own;
    this.#advance();
    return promise;
  }

  /** For a person's own action: settles with the first read that starts after this call, and starts it at once. */
  next(): Promise<void> {
    this.#wanted = true;
    this.#person ??= deferred();
    const { promise } = this.#person;
    this.#advance();
    return promise;
  }

  /** Starts the waiting read, and asks for one if none has started since the user came back. */
  catchUp(): Promise<void> {
    this.#wanted = true;
    if (this.#epoch !== sessionClient().epoch.peek()) this.#own ??= deferred();
    const asked = this.#own?.promise;
    this.#advance();
    return asked ?? this.#running ?? Promise.resolve();
  }

  /** Forgets the waiting reads, so none starts after its owner has gone. */
  cancel(): void {
    this.#wanted = false;
    this.#person?.resolve();
    this.#own?.resolve();
    this.#person = null;
    this.#own = null;
  }

  #advance(): void {
    if (this.#running !== null || !mayRead()) return;
    clearTimeout(this.#timer);
    const wait = this.#notBefore - performance.now();
    if (wait > 0 && this.#own !== null)
      this.#timer = setTimeout(() => this.#advance(), Math.min(Math.ceil(wait), MAX_TIMER_MS));
    const person = this.#person;
    const own = wait > 0 ? null : this.#own;
    if (person === null && own === null) return;
    this.#person = null;
    if (own !== null) this.#own = null;
    this.#epoch = sessionClient().epoch.peek();
    this.#running = this.#read()
      .then((until) => {
        if (until === null) return;
        this.#notBefore = Math.max(this.#notBefore, until);
        if (this.#wanted) this.#own ??= deferred();
      })
      .finally(() => {
        this.#running = null;
        this.#advance();
      });
    for (const asked of [person, own]) if (asked !== null) this.#running.then(asked.resolve, asked.reject);
  }
}
