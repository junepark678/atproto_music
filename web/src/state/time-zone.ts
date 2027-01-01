// The zone times are shown in: the browser's own, or one picked on Settings.
// The pick is the only thing this app keeps beyond the tab (see
// web/test/bundle.test.ts); it is not tied to an account.

import { signal } from '@preact/signals';

export const TIME_ZONE_STORAGE_KEY = 'atmusic.timeZone';

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || value === 'auto') return false;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function readPreference(): string {
  try {
    const stored = localStorage.getItem(TIME_ZONE_STORAGE_KEY);
    return isTimeZone(stored) ? stored : 'auto';
  } catch {
    return 'auto';
  }
}

export const timeZonePreference = signal(readPreference());

export function refreshTimeZonePreference(): void {
  timeZonePreference.value = readPreference();
}

export function setTimeZonePreference(value: string): void {
  const preference = value === 'auto' || isTimeZone(value) ? value : 'auto';
  timeZonePreference.value = preference;
  try {
    if (preference === 'auto') localStorage.removeItem(TIME_ZONE_STORAGE_KEY);
    else localStorage.setItem(TIME_ZONE_STORAGE_KEY, preference);
  } catch {
    // The in-memory preference remains usable when browser storage is blocked.
  }
}

// Another tab changed the setting (`key` is null when it cleared everything).
// The browser specs import format.ts into Node, which has no such events.
globalThis.addEventListener?.('storage', (event) => {
  if (event.key === TIME_ZONE_STORAGE_KEY || event.key === null) refreshTimeZonePreference();
});

/** The zone every time is shown and typed in. */
export function activeTimeZone(): string {
  const preference = timeZonePreference.value;
  return preference === 'auto' ? detectedTimeZone() : preference;
}

/** The browser's own zone. */
export function detectedTimeZone(): string {
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
  return isTimeZone(timeZone) ? timeZone : 'UTC';
}

export function supportedTimeZones(): string[] {
  let zones: string[];
  try {
    const intl = Intl as typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] };
    zones = intl.supportedValuesOf?.('timeZone') ?? ['UTC', 'America/New_York', 'Europe/London', 'Asia/Tokyo'];
  } catch {
    zones = ['UTC', 'America/New_York', 'Europe/London', 'Asia/Tokyo'];
  }
  // A saved zone stays selectable when a browser update renames it in the list.
  if (timeZonePreference.value !== 'auto') zones = [...zones, timeZonePreference.value];
  return [...new Set(['UTC', ...zones])].sort((a, b) => (a === 'UTC' ? -1 : b === 'UTC' ? 1 : a.localeCompare(b)));
}
