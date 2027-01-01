import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatLocalTime } from '../../src/components/format';
import {
  activeTimeZone,
  refreshTimeZonePreference,
  setTimeZonePreference,
  supportedTimeZones,
  TIME_ZONE_STORAGE_KEY,
  timeZonePreference,
} from '../../src/state/time-zone';
import { setTimeZone } from '../setup';

afterEach(() => setTimeZonePreference('auto'));

/** A browser that blocks site data throws on the property itself. */
function blockStorage(): () => void {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get: () => {
      throw new DOMException('blocked', 'SecurityError');
    },
  });
  return () => Object.defineProperty(globalThis, 'localStorage', original);
}

describe('web/test/state/time-zone.test.ts', () => {
  it('follows the browser until a zone is chosen, and keeps only the zone name', () => {
    setTimeZone('Europe/Berlin');
    expect(activeTimeZone()).toBe('Europe/Berlin');
    setTimeZonePreference('Asia/Tokyo');
    expect(activeTimeZone()).toBe('Asia/Tokyo');
    expect(Object.entries(localStorage)).toEqual([[TIME_ZONE_STORAGE_KEY, 'Asia/Tokyo']]);
    setTimeZonePreference('not a zone');
    expect(activeTimeZone()).toBe('Europe/Berlin');
    expect(localStorage).toHaveLength(0);
  });

  it('works for this tab when the browser blocks storage', async () => {
    const unblock = blockStorage();
    try {
      vi.resetModules();
      const fresh = await import('../../src/state/time-zone');
      expect(fresh.activeTimeZone()).toBe('UTC');
      refreshTimeZonePreference();
      expect(timeZonePreference.value).toBe('auto');
      setTimeZonePreference('Asia/Kolkata');
      expect(formatLocalTime('2026-01-15T11:00:00Z')).toBe(
        new Intl.DateTimeFormat(undefined, {
          dateStyle: 'medium',
          timeStyle: 'short',
          timeZone: 'Asia/Kolkata',
        }).format(Date.parse('2026-01-15T11:00:00Z')),
      );
    } finally {
      unblock();
    }
  });

  it('takes over a change made in another tab and ignores other keys', () => {
    localStorage.setItem(TIME_ZONE_STORAGE_KEY, 'Asia/Tokyo');
    window.dispatchEvent(new StorageEvent('storage', { key: 'other' }));
    expect(activeTimeZone()).toBe('UTC');
    window.dispatchEvent(new StorageEvent('storage', { key: TIME_ZONE_STORAGE_KEY }));
    expect(activeTimeZone()).toBe('Asia/Tokyo');
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(activeTimeZone()).toBe('UTC');
  });

  it('lists a saved zone that the browser knows only under another name', () => {
    setTimeZonePreference('US/Eastern');
    expect(Intl.supportedValuesOf('timeZone')).not.toContain('US/Eastern');
    expect(supportedTimeZones()).toContain('US/Eastern');
    expect(supportedTimeZones()[0]).toBe('UTC');
  });
});
