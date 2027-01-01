import { ApiDecodeError, ApiError } from '../api/client';
import { RefusedError } from '../api/refused';
import { type Deferred, deferred } from '../deferred';
import { sessionClient } from '../session/client';

/** Whether a read may start: the tab is in sight, and no check of its session is out or has failed. */
export const mayRead = () => !document.hidden && sessionClient().confirmed.peek();

/** How long a 429 or a 503 asks the next read to wait, in ms (60 s when it does not say). Null for any other outcome. */
export function waitAfter(error: unknown): number | null {
  const answered = error instanceof ApiError || error instanceof ApiDecodeError || error instanceof RefusedError;
  if (!answered || (error.status !== 429 && error.status !== 503)) return null;
  return Math.max(1, error.retryAfterSeconds ?? 60) * 1000;
}

/** The longest delay a browser timer can hold. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * One lifecycle for a polled read: at most one read in flight, at most one
 * waiting behind it, and none started while `mayRead()` says no. The screen
 * calls `catchUp()` when that may have changed, which also settles whatever
 * waited (see useCatchUp).
 *
 * The read answers with its `waitAfter`. Until that time is over only `next()`
 * starts another read, and then the refused one is asked for again.
 */
export class RefreshLane {
  #read: () => Promise<number | null>;
  #running: Promise<void> | null = null;
  #waiting: Deferred<void> | null = null;
  /** The waiting read was asked for by a person, so it need not wait for the pause. */
  #urgent = false;
  #pause: { until: number; timer: ReturnType<typeof setTimeout> } | null = null;
  /** False once the owner has gone, until it asks again. */
  #wanted = false;
  /** The session client's epoch when the latest read started. */
  #epoch: number | null = null;

  constructor(read: () => Promise<number | null>) {
    this.#read = read;
  }

  /** Whether a refusal keeps its own reads back. */
  get paused(): boolean {
    return this.#pause !== null;
  }

  /** Joins the read in flight, or asks for one. */
  poll(): Promise<void> {
    return this.#running ?? this.#ask();
  }

  /** For a person's own action: settles with the first read that starts after this call, and starts it at once. */
  next(): Promise<void> {
    this.#urgent = true;
    return this.#ask();
  }

  /** Starts the waiting read, and asks for one if none has started since the user came back. */
  catchUp(): Promise<void> {
    if (this.#epoch !== sessionClient().epoch.peek()) return this.#ask();
    this.#advance();
    return this.#running ?? Promise.resolve();
  }

  /** Forgets the waiting read, so none starts after its owner has gone. */
  cancel(): void {
    this.#wanted = false;
    this.#urgent = false;
    this.#waiting?.resolve();
    this.#waiting = null;
  }

  #ask(): Promise<void> {
    this.#wanted = true;
    this.#waiting ??= deferred();
    const { promise } = this.#waiting;
    this.#advance();
    return promise;
  }

  #advance(): void {
    const asked = this.#waiting;
    if (asked === null || this.#running !== null || (this.#pause !== null && !this.#urgent) || !mayRead()) return;
    this.#waiting = null;
    this.#urgent = false;
    this.#epoch = sessionClient().epoch.peek();
    const run = this.#read()
      .then((wait) => {
        if (wait !== null) this.#hold(wait);
      })
      .finally(() => {
        this.#running = null;
        this.#advance();
      });
    this.#running = run;
    run.then(asked.resolve, asked.reject);
  }

  /** Pauses for `ms`, or for what is left of a longer pause. */
  #hold(ms: number): void {
    if (this.#wanted) this.#waiting ??= deferred();
    const until = performance.now() + ms;
    if (this.#pause !== null && this.#pause.until >= until) return;
    clearTimeout(this.#pause?.timer);
    const timer = setTimeout(
      () => {
        this.#pause = null;
        this.#advance();
      },
      Math.min(ms, MAX_TIMER_MS),
    );
    this.#pause = { until, timer };
  }
}
