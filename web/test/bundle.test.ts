// @ts-expect-error Node APIs are used only by the test runner; the browser project has no Node type dependency.
import { execFileSync } from 'node:child_process';
// @ts-expect-error Node APIs are used only by the test runner; the browser project has no Node type dependency.
import { readdirSync, readFileSync } from 'node:fs';
// @ts-expect-error Node APIs are used only by the test runner; the browser project has no Node type dependency.
import { dirname, join, resolve } from 'node:path';
// @ts-expect-error Node APIs are used only by the test runner; the browser project has no Node type dependency.
import { fileURLToPath } from 'node:url';
import { beforeAll, expect, it } from 'vitest';

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(webRoot, '..');

beforeAll(() => {
  execFileSync('npm', ['run', 'build', '--workspace', '@atmusic/web'], { cwd: repoRoot, stdio: 'pipe' });
}, 60_000);

function files(dir: string): string[] {
  return (readdirSync(dir, { withFileTypes: true }) as Array<{ name: string; isDirectory(): boolean }>).flatMap(
    (entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? files(path) : [path];
    },
  );
}

/** The text of every source file and of every built script and page. */
function texts(): { source: string; bundle: string } {
  const src = files(join(webRoot, 'src')).filter((path) => /\.(ts|tsx)$/.test(path));
  const assets = files(join(webRoot, 'dist')).filter((path) => /\.(js|html)$/.test(path));
  expect(src.length).toBeGreaterThan(0);
  expect(assets.length).toBeGreaterThan(0);
  const read = (paths: string[]) => paths.map((path) => readFileSync(path, 'utf8')).join('\n');
  return { source: read(src), bundle: read(assets) };
}

it('the built SPA contains no @atproto/oauth-client code, no PDS hostname and no IndexedDB outbox', () => {
  const { source, bundle } = texts();
  expect(source).not.toMatch(/from\s+['"][^'"]*\/oauth(?:\/|['"])/);
  expect(bundle).not.toMatch(/@atproto\/oauth-client/);
  expect(bundle).not.toMatch(/(?:https?:\/\/)?(?:bsky\.social|bsky\.network)/i);
  expect(bundle).not.toContain('indexedDB.open');
  expect(bundle).not.toMatch(/indexedDB\s*\.\s*open/);
});

// No token may be kept in local storage. One harmless preference is: the display time zone.
it('only the chosen time zone is kept in local storage, by state/time-zone.ts under its one key', () => {
  const allowed = join(webRoot, 'src/state/time-zone.ts');
  const users = files(join(webRoot, 'src')).filter((path) => readFileSync(path, 'utf8').includes('localStorage'));
  expect(users).toEqual([allowed]);
  const source: string = readFileSync(allowed, 'utf8');
  expect(source).toContain("export const TIME_ZONE_STORAGE_KEY = 'atmusic.timeZone';");
  // Every use, in full. `preference` is 'auto' or a zone name Intl accepts (web/test/state/time-zone.test.ts).
  expect(source).toContain("const preference = value === 'auto' || isTimeZone(value) ? value : 'auto';");
  expect(source.match(/.*localStorage.*/g)?.map((line) => line.trim())).toEqual([
    'const stored = localStorage.getItem(TIME_ZONE_STORAGE_KEY);',
    "if (preference === 'auto') localStorage.removeItem(TIME_ZONE_STORAGE_KEY);",
    'else localStorage.setItem(TIME_ZONE_STORAGE_KEY, preference);',
  ]);

  // The built app has those three calls and no other, all with the variable that holds the key.
  const { bundle } = texts();
  const key = /([\w$]+)=[`'"]atmusic\.timeZone[`'"]/.exec(bundle)?.[1];
  expect(key).toBeDefined();
  const uses = bundle.match(/localStorage(?:\.\w+\([\w$]+)?/g) ?? [];
  expect(uses.sort()).toEqual(['getItem', 'removeItem', 'setItem'].map((call) => `localStorage.${call}(${key}`));
});

it('the built SPA takes no build-time value and contains no API key or address on another origin', () => {
  const { source, bundle } = texts();
  const build = ['index.html', 'vite.config.ts'].map((path) => readFileSync(join(webRoot, path), 'utf8')).join('\n');
  // The ways Vite can copy a value of the build machine into the app.
  expect(source + build).not.toMatch(/import\.meta\.env|process\.env|loadEnv|%VITE_|\bdefine:/);
  // Last.fm API keys and shared secrets are 32 hex digits; our own keys are longer.
  expect(bundle).not.toMatch(/\b[0-9a-f]{32,}\b/i);
  // ListenBrainz tokens are UUIDs. The one UUID here is the example in the scrobble form's recording ID hint.
  const example = '13f12616-51d7-4023-a70b-a288ced4693a';
  const uuids = bundle.match(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi) ?? [];
  expect(uuids.filter((uuid) => uuid !== example)).toEqual([]);
  // XML namespaces, links to MusicBrainz pages and a library's error text. The app can't call another
  // origin anyway: `connect-src 'self'` (scripts/test/gen-config.test.ts).
  const known = ['http://www.w3.org', 'https://github.com', 'https://musicbrainz.org'];
  const origins = new Set(bundle.match(/(?:https?|wss?):\/\/[a-z0-9.-]+/gi));
  expect([...origins].filter((origin) => !known.includes(origin))).toEqual([]);
});
