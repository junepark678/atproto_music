// Text formatting shared by the screens. Times use the browser's selected
// display zone (or its automatic zone); API timestamps remain UTC instants.

import { ApiDecodeError, ApiError, ApiNetworkError } from '../api/client';
import { RefusedError } from '../api/refused';
import { SessionCheckFailedError } from '../session/client';
import { activeTimeZone } from '../state/time-zone';

export interface LocalTimeOptions {
  /** Append the short zone name (e.g. "GMT+9") where the reader must know the zone. */
  zone?: boolean;
}

/** Epoch ms → a local date and time, e.g. `Jan 15, 2026, 8:00 PM`. */
export function formatLocalTimeMs(ms: number, options: LocalTimeOptions = {}): string {
  const timeZone = activeTimeZone();
  const text = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(ms);
  return options.zone ? `${text} ${zoneName(ms)}` : text;
}

/** A UTC RFC 3339 timestamp → local date and time (the raw value when it does not parse). */
export function formatLocalTime(timestamp: string, options: LocalTimeOptions = {}): string {
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms) ? timestamp : formatLocalTimeMs(ms, options);
}

/** A UTC RFC 3339 timestamp → local clock time, e.g. `2:32 PM`. */
export function formatLocalClock(timestamp: string): string {
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms)
    ? timestamp
    : new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: activeTimeZone() }).format(ms);
}

/** Epoch ms or a timestamp → a local calendar date, e.g. `Jan 15, 2026`. */
export function formatLocalDate(value: string | number): string {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isNaN(ms)
    ? String(value)
    : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: activeTimeZone() }).format(ms);
}

/** The viewer's short zone name at `ms`, e.g. `GMT+9` or `PST`. */
export function zoneName(ms: number): string {
  const part = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short', timeZone: activeTimeZone() })
    .formatToParts(ms)
    .find((p) => p.type === 'timeZoneName');
  return part?.value ?? '';
}

/** Epoch ms → a `datetime-local` input value: what a clock in `timeZone` shows (`2026-01-15T20:00:00`). */
export function toLocalInput(ms: number, timeZone = activeTimeZone()): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(ms)
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.year!.padStart(4, '0')}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

const DAY_MS = 86_400_000;

/**
 * The instant at which a clock in `timeZone` shows `local` (`2026-01-15T20:00:00`).
 *
 * The clock is ahead of UTC by the offset in force either the day before or
 * the day after; the two differ only around a clock change. A time the clock
 * shows twice is the earlier one. A time it skips is read with the offset from
 * before the change, which moves it forward by the length of the gap, as
 * `new Date(y, m, d, …)` does.
 */
function instantOf(local: string, timeZone: string): number {
  const asUtc = Date.parse(`${local}Z`);
  if (Number.isNaN(asUtc)) return Number.NaN;
  const offsetAt = (ms: number) => Date.parse(`${toLocalInput(ms, timeZone)}Z`) - ms;
  const withOffsetBefore = asUtc - offsetAt(asUtc - DAY_MS);
  const withOffsetAfter = asUtc - offsetAt(asUtc + DAY_MS);
  // (The day after the last four-digit year has no offset that this can read.)
  const shown = [withOffsetBefore, withOffsetAfter].filter(
    (ms) => !Number.isNaN(ms) && toLocalInput(ms, timeZone) === local,
  );
  return shown.length > 0 ? Math.min(...shown) : withOffsetBefore;
}

/**
 * A `datetime-local` value typed in `timeZone` → a UTC RFC 3339 timestamp with
 * whole seconds. A value that already carries a zone (`Z` or an offset) is
 * kept as that instant; a value that does not parse is returned unchanged so
 * the core validator reports it.
 */
export function localInputToUtc(value: string, timeZone = activeTimeZone()): string {
  const trimmed = value.trim();
  const local = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2})?$/.exec(trimmed);
  const ms = local
    ? instantOf(`${local[1]}${local[2] ?? ':00'}`, timeZone)
    : /(Z|[+-]\d{2}:\d{2})$/i.test(trimmed)
      ? Date.parse(trimmed)
      : Number.NaN;
  if (Number.isNaN(ms)) return trimmed;
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

/** A `datetime-local` value typed in zone `from` → the same moment as zone `to` shows it. */
export function convertLocalInput(value: string, from: string, to: string): string {
  if (from === to) return value;
  const ms = Date.parse(localInputToUtc(value, from));
  return Number.isNaN(ms) ? value : toLocalInput(ms, to);
}

const DID_TOKEN = /did:(?:plc|web):[A-Za-z0-9._:%-]*[A-Za-z0-9_%-]/g;

/**
 * Text that came from the server (job and operation errors, validation
 * reasons) with every DID replaced by "an account": DIDs are never shown to
 * the user outside of URLs.
 */
export function scrubDids(text: string): string {
  return text.replace(DID_TOKEN, 'an account');
}

/** `n scrobble(s)`. */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A user-safe sentence for a failed API call. Server text is never echoed. */
export function describeFailure(error: unknown): string {
  return scrubDids(failureText(error));
}

const tryAgain = (seconds: number | null) =>
  seconds ? ` Try again in ${plural(seconds, 'second')}.` : ' Try again shortly.';

function failureText(error: unknown): string {
  if (error instanceof SessionCheckFailedError) return error.message;
  if (error instanceof RefusedError) {
    if (error.status === 409 && error.code === 'idempotency_conflict')
      return 'This action key was already used for different content. Try the action again once; it will receive a new key.';
    if (error.status === 429) return `Too many requests.${tryAgain(error.retryAfterSeconds)}`;
    if (error.status === 503 && error.code === 'publication_disabled')
      return 'Publishing is disabled for this deployment. Your action was not queued.';
    if (error.status === 503)
      return `${error.code === 'service_busy' ? 'The server is busy.' : 'The service is temporarily unavailable.'}${tryAgain(error.retryAfterSeconds)}`;
    if (error.status === 507 || error.code === 'insufficient_storage')
      return 'The server has no space to queue this action. Nothing was published.';
  }
  if (error instanceof ApiError) {
    const ref = ` (${error.code}, request ${error.requestId})`;
    if (error.status === 429) return `Too many requests.${tryAgain(error.retryAfterSeconds)}${ref}`;
    if (error.status === 503)
      return `The service is temporarily unavailable.${tryAgain(error.retryAfterSeconds)}${ref}`;
    if (error.status >= 500) return `The server could not answer.${ref}`;
    if (error.status === 404) return `Nothing was found here.${ref}`;
    return `The request was refused.${ref}`;
  }
  if (error instanceof ApiNetworkError) return 'The server could not be reached. Check your connection.';
  if (error instanceof ApiDecodeError) return 'The server sent a response this app does not understand.';
  return 'Something went wrong.';
}

export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}
