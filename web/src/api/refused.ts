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
  ) {
    super(`${what} (${status})`);
    this.name = 'RefusedError';
  }
}

/** The error for a response that is not ok. `what` names the request. */
export async function refused(what: string, response: Response): Promise<RefusedError> {
  const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
  const code = body?.error?.code;
  return new RefusedError(
    what,
    response.status,
    typeof code === 'string' ? code : 'request_failed',
    parseRetryAfter(response.headers.get('retry-after')),
  );
}

export function parseRetryAfter(value: string | null): number | null {
  if (value === null || !/^[0-9]+$/.test(value.trim())) return null;
  const seconds = Number(value.trim());
  return Number.isSafeInteger(seconds) ? seconds : null;
}
