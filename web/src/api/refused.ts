// An answer that says no, for the clients that do not go through ApiClient.

/** A request the server refused. `message` is for the log, never for the screen (see describeFailure). */
export class RefusedError extends Error {
  constructor(
    what: string,
    readonly status: number,
    /** The server's error code, or `request_failed` when it sent none. */
    readonly code: string,
    /** Parsed `Retry-After` (delta seconds) when the server sent one. */
    readonly retryAfterSeconds: number | null,
    /** See retryTime. */
    readonly notBefore: number | null = retryTime(status, retryAfterSeconds),
  ) {
    super(`${what} (${status})`);
    this.name = 'RefusedError';
  }
}

/** The error for a response that is not ok, for a caller that needs no code: it is there with the headers. */
export function refusedByHeaders(what: string, response: Response): RefusedError {
  return new RefusedError(
    what,
    response.status,
    'request_failed',
    parseRetryAfter(response.headers.get('retry-after')),
  );
}

/** The error for a response that is not ok. `what` names the request. */
export async function refused(what: string, response: Response): Promise<RefusedError> {
  const { status, retryAfterSeconds, notBefore } = refusedByHeaders(what, response);
  const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
  const code = body?.error?.code;
  return new RefusedError(
    what,
    status,
    typeof code === 'string' ? code : 'request_failed',
    retryAfterSeconds,
    notBefore,
  );
}

/**
 * When a request that has just been answered may be repeated, as a
 * `performance.now()`: after a 429 or a 503 once `Retry-After` is over, or
 * 60 s without one. Null for any other status.
 */
export function retryTime(status: number, retryAfterSeconds: number | null): number | null {
  if (status !== 429 && status !== 503) return null;
  return performance.now() + Math.max(1, retryAfterSeconds ?? 60) * 1000;
}

export function parseRetryAfter(value: string | null): number | null {
  if (value === null || !/^[0-9]+$/.test(value.trim())) return null;
  const seconds = Number(value.trim());
  return Number.isSafeInteger(seconds) ? seconds : null;
}
