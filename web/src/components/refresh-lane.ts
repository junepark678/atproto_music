interface Waiting {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason: unknown) => void;
}

// Promise.withResolvers() is newer than the browsers the bundle targets.
function waiting(): Waiting {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * One lifecycle for a polled read: at most one read in flight, at most one
 * waiting behind it, and none started while the tab is hidden. The owner calls
 * `next()` when the tab becomes visible, which also settles whatever waited.
 */
export class RefreshLane {
  #read: () => Promise<void>;
  #running: Promise<void> | null = null;
  #waiting: Waiting | null = null;

  constructor(read: () => Promise<void>) {
    this.#read = read;
  }

  /** Joins the read in flight, or asks for one. */
  poll(): Promise<void> {
    return this.#running ?? this.next();
  }

  /** Settles with the first read that starts after this call. */
  next(): Promise<void> {
    if (this.#running === null && !document.hidden) return this.#start();
    this.#waiting ??= waiting();
    return this.#waiting.promise;
  }

  /** Forgets the waiting read, so none starts after its owner has gone. */
  cancel(): void {
    this.#waiting?.resolve();
    this.#waiting = null;
  }

  #start(): Promise<void> {
    const queued = this.#waiting;
    this.#waiting = null;
    const run = this.#read().finally(() => {
      this.#running = null;
      if (this.#waiting !== null && !document.hidden) void this.#start();
    });
    this.#running = run;
    if (queued === null) return run;
    run.then(queued.resolve, queued.reject);
    return queued.promise;
  }
}
