import { afterEach, describe, expect, it } from 'vitest';
import {
  convertLocalInput,
  formatLocalClock,
  formatLocalDate,
  formatLocalTime,
  formatLocalTimeMs,
  localInputToUtc,
  scrubDids,
  toLocalInput,
  zoneName,
} from '../../src/components/format';
import { emptyForm, formInput, validateForm } from '../../src/routes/scrobble';
import { activeTimeZone, setTimeZonePreference } from '../../src/state/time-zone';
import { setTimeZone } from '../setup';

const AT = Date.UTC(2026, 0, 15, 11, 0, 0); // 2026-01-15T11:00:00Z
const clock = { nowMs: () => AT };
const values = (listenedAt: string) => ({
  artist: 'Artist',
  track: 'Track',
  album: '',
  listenedAt,
  timeZone: activeTimeZone(),
  durationSeconds: '',
  recordingMbid: '',
});

afterEach(() => setTimeZonePreference('auto'));

describe('web/test/components/local-time.test.ts', () => {
  it('renders times in the pinned UTC zone with the viewer locale formatter', () => {
    const expected = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(AT);
    expect(formatLocalTime('2026-01-15T11:00:00Z')).toBe(expected);
    expect(formatLocalTime('not a time')).toBe('not a time');
    expect(toLocalInput(AT)).toBe('2026-01-15T11:00:00');
  });

  it('Asia/Seoul renders local times and the scrobble form round-trips local input to the UTC instant', () => {
    setTimeZone('Asia/Seoul');
    const shown = formatLocalTime('2026-01-15T11:00:00Z', { zone: true });
    expect(shown).toBe(
      `${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(AT)} ${zoneName(AT)}`,
    );
    expect(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23' }).format(AT)).toBe('20');
    expect(zoneName(AT)).toMatch(/\+9|KST/);
    expect(formatLocalDate('2026-01-15T20:00:00Z')).toBe(
      new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(Date.UTC(2026, 0, 16)),
    );

    // The form is prefilled with local now and sends the UTC instant.
    expect(emptyForm(clock).listenedAt).toBe('2026-01-15T20:00:00');
    expect(toLocalInput(AT, 'UTC')).toBe('2026-01-15T11:00:00');
    expect(formInput(values('2026-01-15T20:00:00')).input.listenedAt).toBe('2026-01-15T11:00:00Z');
    expect(formInput(values('2026-01-15T20:00')).input.listenedAt).toBe('2026-01-15T11:00:00Z');
    expect(localInputToUtc('2026-01-15T11:00:00Z')).toBe('2026-01-15T11:00:00Z');

    // At most 5 minutes in the future, measured on the converted instant.
    expect(validateForm(values('2026-01-15T20:04:00'), 'com.example.atmusic', clock).listenedAt).toBeUndefined();
    expect(validateForm(values('2026-01-15T20:06:00'), 'com.example.atmusic', clock).listenedAt).toBeDefined();
  });

  it('scrubs DIDs from server-provided text', () => {
    expect(scrubDids('cannot follow did:plc:aaaaaaaaaaaaaaaaaaaaaaaa or did:web:music.example.com.')).toBe(
      'cannot follow an account or an account.',
    );
  });

  it.each([
    ['Asia/Tokyo', '2026-01-15T20:00:00', '2026-01-15T11:00:00Z'],
    ['America/New_York', '2026-03-08T03:30:00', '2026-03-08T07:30:00Z'],
    ['UTC', '2026-01-15T11:00:00', '2026-01-15T11:00:00Z'],
  ])('formats and round-trips in %s', (zone, local, instant) => {
    setTimeZonePreference(zone);
    const ms = Date.parse(instant);
    expect(toLocalInput(ms)).toBe(local);
    expect(localInputToUtc(local)).toBe(instant);
    expect(formatLocalTimeMs(ms)).toBe(
      new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: zone,
      }).format(ms),
    );
    expect(formatLocalClock(instant)).toBe(
      new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: zone }).format(ms),
    );
  });

  // `new Date` without a zone is the reference: it reads a repeated time as the
  // earlier one and moves a skipped time forward by the gap.
  const CLOCK_CHANGES = [
    ['Europe/Berlin', 'before the repeated hour', '2026-10-25T01:59:59', '2026-10-24T23:59:59Z'],
    ['Europe/Berlin', 'start of the repeated hour', '2026-10-25T02:00:00', '2026-10-25T00:00:00Z'],
    ['Europe/Berlin', 'in the repeated hour', '2026-10-25T02:30:00', '2026-10-25T00:30:00Z'],
    ['Europe/Berlin', 'after the repeated hour', '2026-10-25T03:00:00', '2026-10-25T02:00:00Z'],
    ['Europe/Berlin', 'before the skipped hour', '2026-03-29T01:59:59', '2026-03-29T00:59:59Z'],
    ['Europe/Berlin', 'in the skipped hour', '2026-03-29T02:30:00', '2026-03-29T01:30:00Z'],
    ['Europe/Berlin', 'after the skipped hour', '2026-03-29T03:00:00', '2026-03-29T01:00:00Z'],
    ['America/New_York', 'in the repeated hour', '2026-11-01T01:30:00', '2026-11-01T05:30:00Z'],
    ['America/New_York', 'in the skipped hour', '2026-03-08T02:30:00', '2026-03-08T07:30:00Z'],
    ['Asia/Kolkata', 'on an ordinary day', '2026-01-15T16:30:00', '2026-01-15T11:00:00Z'],
    ['Australia/Lord_Howe', 'in the repeated half hour', '2026-04-05T01:45:00', '2026-04-04T14:45:00Z'],
    ['Australia/Lord_Howe', 'in the skipped half hour', '2026-10-04T02:15:00', '2026-10-03T15:45:00Z'],
  ] as const;

  it.each(CLOCK_CHANGES)('%s as the automatic zone, %s: %s is %s', (zone, _when, local, instant) => {
    setTimeZone(zone);
    expect(new Date(local).getTime()).toBe(Date.parse(instant));
    expect(localInputToUtc(local)).toBe(instant);
  });

  it.each(CLOCK_CHANGES)('%s as the chosen zone, %s: %s is %s', (zone, _when, local, instant) => {
    setTimeZonePreference(zone);
    expect(localInputToUtc(local)).toBe(instant);
  });

  it.each(['automatic', 'chosen'])('accepts the prefilled time in the repeated hour (%s zone)', (kind) => {
    if (kind === 'automatic') setTimeZone('Europe/Berlin');
    else setTimeZonePreference('Europe/Berlin');
    const now = { nowMs: () => Date.parse('2026-10-25T00:30:00Z') };
    const form = { ...emptyForm(now), artist: 'Artist', track: 'Track' };
    expect(form.listenedAt).toBe('2026-10-25T02:30:00');
    expect(validateForm(form, 'com.example.atmusic', now)).toEqual({});
    expect(formInput(form).input.listenedAt).toBe('2026-10-25T00:30:00Z');
  });

  it.each(['0002-01-15T11:00:00', '9999-12-31T23:30:00', '2026-13-01T00:00:00'])(
    'refuses %s without failing, as while a year is being typed',
    (typed) => {
      for (const zone of ['America/New_York', 'UTC', 'Asia/Tokyo']) {
        const form = { ...values(typed), timeZone: zone };
        expect(validateForm(form, 'com.example.atmusic', clock).listenedAt).toBeDefined();
        expect(() => convertLocalInput(typed, zone, 'Europe/Berlin')).not.toThrow();
      }
    },
  );

  it('converts a typed time between zones and leaves an unfinished one alone', () => {
    expect(convertLocalInput('2026-01-15T11:00:00', 'UTC', 'America/New_York')).toBe('2026-01-15T06:00:00');
    expect(convertLocalInput('2026-01-15T11:00', 'UTC', 'Asia/Kolkata')).toBe('2026-01-15T16:30:00');
    expect(convertLocalInput('2026-01-15T11:00', 'UTC', 'UTC')).toBe('2026-01-15T11:00');
    expect(convertLocalInput('', 'UTC', 'Asia/Kolkata')).toBe('');
  });
});
