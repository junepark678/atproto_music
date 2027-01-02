// Deterministic local time: every web test runs in UTC unless it calls
// setTimeZone itself (Node re-reads TZ for Date and Intl on assignment).
import { afterEach, expect } from 'vitest';

export function setTimeZone(zone: string): void {
  (globalThis as unknown as { process: { env: Record<string, string> } }).process.env.TZ = zone;
}

setTimeZone('UTC');
afterEach(() => setTimeZone('UTC'));

// No test reaches the network, not even with what an earlier one left behind.
const stray: string[] = [];
globalThis.fetch = async (input: RequestInfo | URL) => {
  stray.push(String(input));
  throw new TypeError(`No server is stubbed for ${input}`);
};
afterEach(() => expect(stray.splice(0), 'requests without a stubbed server').toEqual([]));
