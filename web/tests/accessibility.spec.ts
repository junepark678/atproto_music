// Accessibility of the SPA on the e2e stack (W6-03; M7.4.3 a11y_screens and
// keyboard_journey, M7.1.3 keyboard_shell).
//
// - axe-core (@axe-core/playwright) on every route, anonymous and signed in,
//   in the states a user meets (loaded data, empty lists, not-found, form
//   errors, the disconnect confirmation): no serious or critical violation.
// - Keyboard: Tab and Enter reach every navigation destination, and a
//   keyboard-only user signs in, submits a scrobble, switches statistics
//   windows, follows and unfollows, and signs out; every control reached has
//   a visible focus indicator (`:focus-visible` with an outline or shadow, on
//   screen).
//
// The signed-in user is carol (pds2.test, scripts/e2e/dev-env.ts), whom the
// MVP journey never uses; bob (pds2.test, one seeded scrobble) is the
// account she follows. Each test has its own browser context.

import { SESSION_DID_HEADER } from '@atmusic/core/api-types';
import AxeBuilder from '@axe-core/playwright';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import profile from '../../api/examples/profile.json' with { type: 'json' };
import scrobblePage from '../../api/examples/scrobble-page.json' with { type: 'json' };
import {
  account,
  authorizeOnFixtureAs,
  type E2eAccount,
  type E2eNetwork,
  pdsListRecords,
  portsFromEnv,
  readNetwork,
  workerOrigin,
} from '../../scripts/e2e/dev-env';
import { toLocalInput } from '../src/components/format';
import { expect, test } from './fixtures';

let net: E2eNetwork;
let bob: E2eAccount;
let carol: E2eAccount;

const enc = encodeURIComponent;

async function profileStatus(request: APIRequestContext, did: string): Promise<number> {
  return (await request.get(`/api/v1/users/${enc(did)}/profile`)).status();
}

test.beforeAll(async () => {
  net = readNetwork();
  bob = account(net, 'bob');
  carol = account(net, 'carol');
  const origin = workerOrigin(portsFromEnv());
  const notify = await fetch(`${origin}/api/v1/notify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ did: bob.did }),
  });
  expect(notify.status).toBe(202);
  await expect
    .poll(
      async () => {
        const response = await fetch(`${origin}/api/v1/users/${enc(bob.did)}/profile`);
        return response.status;
      },
      { timeout: 60_000 },
    )
    .toBe(200);
});

test('public profile now-playing card is rendered and accessible', async ({ page }) => {
  const releaseMbid = '33333333-3333-4333-8333-333333333333';
  const coverRoute = `**/api/v1/cover-art/${releaseMbid}`;
  const releaseCover = Promise.withResolvers<void>();
  await page.route(coverRoute, async (route) => {
    await releaseCover.promise;
    await route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="64"><rect width="80" height="64" fill="navy"/></svg>',
    });
  });
  await page.route('**/api/v1/users/*/now-playing', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        nowPlaying: {
          artist: 'Björk',
          track: 'Jóga',
          album: 'Homogenic',
          releaseMbid,
          startedAt: '2026-01-15T11:58:00Z',
          updatedAt: '2026-01-15T11:58:00Z',
          expiresAt: '2026-01-15T12:03:00Z',
          durationSeconds: 180,
          source: 'web',
          shared: true,
        },
        serverTime: '2026-01-15T12:00:00Z',
      }),
    }),
  );
  await page.goto(`/u/${bob.did}`, { waitUntil: 'domcontentloaded' });
  await settled(page, `@${bob.handle}`);
  await expect(page.getByRole('article', { name: 'Now playing' })).toContainText('Jóga');
  await expect(page.getByRole('progressbar', { name: 'Track progress' })).toHaveAttribute('max', '180');
  await expect(page.getByRole('progressbar', { name: 'Track progress' })).toHaveAttribute(
    'aria-valuetext',
    /^\d:\d{2} \/ 3:00$/,
  );
  const artwork = page.locator('.now-playing-art');
  const cover = artwork.locator('img');
  try {
    await expect(artwork).toHaveCSS('border-radius', '50%');
    await expect(cover).toHaveCSS('opacity', '0');
  } finally {
    releaseCover.resolve();
  }
  await cover.evaluate((img) => img.decode());
  await expect(cover).toHaveCSS('opacity', '1');
  await expect(artwork).toHaveCSS('border-radius', '0px');
  await expect(cover).toHaveCSS('object-fit', 'contain');
  await expectAccessible(page, 'public profile with now-playing card');

  await page.route(coverRoute, (route) => route.fulfill({ status: 404 }));
  await page.reload();
  await expect(artwork).toBeVisible();
  await expect(cover).toHaveCount(0);
  await expect(artwork).toHaveCSS('border-radius', '50%');
});

// ---------------------------------------------------------------------------
// Helpers

function nav(page: Page): Locator {
  return page.getByRole('navigation', { name: 'Primary' });
}

function heading(page: Page): Locator {
  return page.getByRole('heading', { level: 1 });
}

/** The screen has rendered: its h1 is shown and no loading state is left. */
async function settled(page: Page, title: string | RegExp): Promise<void> {
  await expect(heading(page)).toHaveText(title);
  await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
}

/** Serious and critical axe violations on the current page (WCAG 2.x A/AA rules). */
async function seriousViolations(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
    .analyze();
  expect(results.passes.length).toBeGreaterThan(0); // axe really ran against the page
  return results.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

async function expectAccessible(page: Page, label: string): Promise<void> {
  expect(await seriousViolations(page), label).toEqual([]);
}

/** Mouse sign-in as `acct` through the dev-env PDS; lands on /feed. */
async function signIn(page: Page, request: APIRequestContext, acct: E2eAccount): Promise<void> {
  await page.goto('/signin');
  await page.getByLabel('Your handle').fill(acct.handle);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await authorizeOnFixtureAs(page, acct);
  await page.waitForURL((u) => u.pathname === '/feed');
  await expect(nav(page).getByRole('link', { name: 'Settings' })).toBeVisible();
  await expect.poll(() => profileStatus(request, acct.did), { timeout: 60_000 }).toBe(200);
}

interface FocusState {
  tag: string;
  name: string;
  focusVisible: boolean;
  indicator: boolean;
  onScreen: boolean;
}

/** What the focused element looks like (null when nothing but the body has focus). */
async function focusState(page: Page): Promise<FocusState | null> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (el === null || el === document.body) return null;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      name: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim(),
      focusVisible: el.matches(':focus-visible'),
      indicator:
        (style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) >= 2) || style.boxShadow !== 'none',
      onScreen:
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < window.innerHeight &&
        rect.left < window.innerWidth,
    };
  });
}

async function expectVisibleFocus(page: Page, label: string): Promise<void> {
  const state = await focusState(page);
  expect(state, `${label}: something has focus`).not.toBeNull();
  expect(
    { focusVisible: state?.focusVisible, indicator: state?.indicator, onScreen: state?.onScreen },
    `${label}: visible focus on <${state?.tag}> "${state?.name}"`,
  ).toEqual({ focusVisible: true, indicator: true, onScreen: true });
}

/** Presses Tab until `target` has focus (at most `max` times), then checks the focus is visible. */
async function tabTo(page: Page, target: Locator, label: string, max = 80): Promise<void> {
  await expect(target).toBeVisible();
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((el) => el === document.activeElement)) {
      await expectVisibleFocus(page, label);
      return;
    }
  }
  throw new Error(`${label}: not reached with ${max} Tab presses`);
}

// ---------------------------------------------------------------------------

test('long verified handles fit signed-in screens on a narrow phone', async ({ page, request }) => {
  await signIn(page, request, carol);
  await page.setViewportSize({ width: 320, height: 700 });
  const handle = `${'w'.repeat(60)}.${'a'.repeat(50)}.test`;
  await page.route('**/api/v1/users/*/profile', (route) =>
    route.fulfill({ json: { ...profile, did: carol.did, handle } }),
  );
  for (const path of ['/settings', '/signin', `/u/${carol.did}`]) {
    await page.goto(path);
    const main = page.getByRole('main');
    await expect(main).toContainText(`@${handle}`);
    await expect(main).not.toContainText(carol.did);
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBe(320);
    for (const link of await nav(page).getByRole('link').all()) {
      await expect(link).toBeInViewport();
      await link.click({ trial: true });
    }
  }
});

/** Serves populated settings subpages whose user-chosen names are `name`, one unbroken word. */
async function populateSettings(page: Page, name: string): Promise<void> {
  const headers = { [SESSION_DID_HEADER]: carol.did };
  const createdAt = '2026-01-15T12:00:00Z';
  const credential = { id: 'credential-1', label: name, createdAt, lastUsedAt: null };
  await page.route('**/api/v1/account/credentials', (route) =>
    route.fulfill({
      headers,
      json: {
        appPasswords: [credential],
        listenbrainzTokens: [credential],
        lastfmApps: [{ apiKey: 'key-1', name, createdAt }],
        lastfmSessions: [{ id: 'session-1', apiKey: 'key-1', clientName: name, createdAt, lastUsedAt: null }],
      },
    }),
  );
  await page.route('**/api/v1/links', (route) =>
    route.fulfill({
      headers,
      json: {
        items: [
          {
            id: 'link-1',
            service: 'listenbrainz',
            remoteUser: name,
            forwardScrobbles: true,
            forwardNowPlaying: true,
            status: 'active',
            lastError: null,
            createdAt,
            updatedAt: createdAt,
          },
        ],
      },
    }),
  );
  await page.route('**/api/v1/imports', (route) =>
    route.fulfill({
      headers,
      json: {
        items: [
          {
            id: 'import-1',
            source: 'listenbrainz_api',
            remoteUser: name,
            state: 'done',
            fetched: 10,
            staged: 10,
            duplicates: 0,
            invalid: 0,
            written: 10,
            failed: 0,
            etaSeconds: null,
            error: null,
            createdAt,
            updatedAt: createdAt,
          },
        ],
      },
    }),
  );
}

const SETTINGS_SUBPAGES = [
  ['/settings/credentials', 'Credentials'],
  ['/settings/links', 'Connected services'],
  ['/settings/imports', 'Import listening history'],
] as const;

test('populated settings subpages fit a narrow phone with 64-character names', async ({ page, request }) => {
  await signIn(page, request, carol);
  await page.setViewportSize({ width: 320, height: 700 });
  const name = 'W'.repeat(64);
  await populateSettings(page, name);
  for (const [path, title] of SETTINGS_SUBPAGES) {
    await page.goto(path);
    await settled(page, title);
    await expect(page.getByRole('main')).toContainText(name);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBe(320);
  }
  await page.goto('/settings/credentials');
  await expect(page.getByRole('button', { name: 'Revoke' })).toHaveCount(3);
  for (const revoke of await page.getByRole('button', { name: 'Revoke' }).all()) await revoke.click({ trial: true });
});

/** Lowest contrast of each text control's border against its own fill and the surface behind it. */
async function controlBorderContrast(page: Page): Promise<Array<{ control: string; ratio: number }>> {
  return page.evaluate(() => {
    const channels = (color: string) => (color.match(/[\d.]+/g) ?? []).map(Number);
    const luminance = (color: string) => {
      const [r = 0, g = 0, b = 0] = channels(color)
        .slice(0, 3)
        .map((value) => value / 255)
        .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: string, b: string) => {
      const [dark = 0, light = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
      return (light + 0.05) / (dark + 0.05);
    };
    const surfaceBehind = (element: Element) => {
      for (let node = element.parentElement; node !== null; node = node.parentElement) {
        const { backgroundColor } = getComputedStyle(node);
        if (channels(backgroundColor)[3] !== 0) return backgroundColor;
      }
      throw new Error('no opaque background');
    };
    return [
      ...document.querySelectorAll('main :is(input:not([type="checkbox"], [type="radio"]), select, textarea)'),
    ].map((element) => {
      const { borderTopColor, backgroundColor } = getComputedStyle(element);
      const ratio = Math.min(
        contrast(borderTopColor, backgroundColor),
        contrast(borderTopColor, surfaceBehind(element)),
      );
      return { control: element.id, ratio };
    });
  });
}

test('form controls keep a 3:1 border and pass axe in light and dark mode', async ({ page, request }) => {
  test.setTimeout(180_000);
  const check = async (path: string, title: string) => {
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.goto(path);
      await settled(page, title);
      await expectAccessible(page, `${path} ${colorScheme}`);
      // The same control inside a card, whose surface differs from the page's.
      await page.evaluate(() => {
        const card = document.createElement('div');
        card.className = 'link-card';
        const input = document.createElement('input');
        input.id = 'control-in-card';
        card.append(input);
        document.getElementById('main')?.append(card);
      });
      const controls = await controlBorderContrast(page);
      expect(controls.length, path).toBeGreaterThan(1);
      for (const { control, ratio } of controls)
        expect(ratio, `${path} ${colorScheme} #${control} has ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(3);

      const input = page.locator('#control-in-card');
      const border = () => input.evaluate((element) => getComputedStyle(element).borderTopColor);
      const states = [await border()];
      await input.hover();
      states.push(await border());
      await page.mouse.move(0, 0);
      await input.evaluate((element) => element.setAttribute('aria-invalid', 'true'));
      states.push(await border());
      expect(new Set(states).size, `${path} ${colorScheme}: resting, hover and invalid borders`).toBe(3);
      await input.focus();
      await expectVisibleFocus(page, `${path} ${colorScheme} control`);
      await expect(input).toHaveCSS('opacity', '1');
      await input.evaluate((element: HTMLInputElement) => {
        element.disabled = true;
      });
      await expect(input).toHaveCSS('opacity', '0.65');
    }
  };
  await check('/signin', 'Sign in');
  await signIn(page, request, carol);
  await populateSettings(page, 'W'.repeat(64));
  await check('/scrobble', 'Add a scrobble');
  for (const [path, title] of SETTINGS_SUBPAGES) await check(path, title);
});

test('long track titles fit a narrow feed and scope tabs work from the keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  const track = 'X'.repeat(130);
  await page.route('**/api/v1/feed?scope=global', (route) =>
    route.fulfill({ json: { ...scrobblePage, items: [{ ...scrobblePage.items[0], track }] } }),
  );
  await page.goto('/feed');
  await expect(page.getByRole('link', { name: `${track} (MusicBrainz)` })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  const global = page.getByRole('tab', { name: 'Global' });
  const following = page.getByRole('tab', { name: 'Following' });
  await global.focus();
  await page.keyboard.press('Control+End');
  await expect(global).toBeFocused();
  await expect(global).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('tabpanel')).toBeFocused();
  await global.focus();
  for (const [key, focused] of [
    ['End', following],
    ['Home', global],
    ['ArrowLeft', following],
    ['ArrowRight', global],
  ] as const) {
    await page.keyboard.press(key);
    await expect(focused).toBeFocused();
    await expect(focused).toHaveAttribute('tabindex', '0');
    await expect(global).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tabpanel', { name: 'Global' })).toContainText(track);
  }
  await page.keyboard.press('End');
  await page.keyboard.press('Space');
  await expect(following).toHaveAttribute('aria-selected', 'true');
});

test('signin, feed, profile, scrobble, settings/links, settings/imports, settings/credentials and lastfm/authorize have no axe violations', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const unknownDid = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';

  // Anonymous.
  const anonymous: Array<[string, string | RegExp]> = [
    ['/', 'Feed'],
    ['/feed', 'Feed'],
    ['/signin', 'Sign in'],
    [`/u/${bob.did}`, `@${bob.handle}`],
    [`/u/${unknownDid}`, 'Profile not found'],
    ['/u/not-a-did', 'Profile not found'],
    ['/scrobble', 'Add a scrobble'],
    ['/settings', 'Settings'],
    ['/settings/links', 'Connected services'],
    ['/settings/imports', 'Import listening history'],
    ['/settings/credentials', 'Credentials'],
    ['/lastfm/authorize', 'Last.fm authorization'],
  ];
  for (const [path, title] of anonymous) {
    await page.goto(path);
    await settled(page, title);
    await expectAccessible(page, `anonymous ${path}`);
  }
  // An unknown path is not an SPA route (a direct load is the Worker's JSON
  // 404, ADR 0004 §15 Q9); the router's not-found screen is reached in-app.
  await page.goto('/feed');
  await settled(page, 'Feed');
  await page.evaluate(() => {
    const link = document.createElement('a');
    link.href = '/no-such-page';
    link.textContent = 'client-side navigation';
    document.getElementById('main')?.append(link);
    link.click();
    link.remove();
  });
  await page.waitForURL((u) => u.pathname === '/no-such-page');
  await settled(page, 'Page not found');
  await expectAccessible(page, 'anonymous /no-such-page (client-side)');
  await page.goto('/feed');
  await page.getByRole('tab', { name: 'Following' }).click();
  await expect(page.locator('#feed-panel [data-state="signin-required"]')).toBeVisible();
  await expectAccessible(page, 'anonymous /feed following');

  // Signed in as carol.
  await signIn(page, request, carol);
  await settled(page, 'Feed');
  await expectAccessible(page, 'signed-in /feed');
  const panel = page.getByRole('tabpanel');
  await expect(panel.locator('li[data-uri]').first()).toBeVisible();
  // Capture the first render with the new label, before a later effect could clear old rows.
  await panel.evaluate((element) => {
    const observer = new MutationObserver(() => {
      element.dataset.rowsAtSwitch = String(element.querySelectorAll('li[data-uri]').length);
      observer.disconnect();
    });
    observer.observe(element, { attributes: true, attributeFilter: ['aria-labelledby'] });
  });
  const releasePage = Promise.withResolvers<void>();
  await page.route(
    '**/api/v1/feed?scope=following*',
    async (route) => {
      await releasePage.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await page.getByRole('tab', { name: 'Global' }).press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Following' })).toBeFocused();
    await expect(panel).toHaveAccessibleName('Global');
    await page.keyboard.press('Enter');
    await expect(panel).toHaveAttribute('data-rows-at-switch', '0');
    await expect(panel.locator('[data-state="loading"]')).toBeVisible();
  } finally {
    releasePage.resolve();
  }
  await expect(page.locator('#feed-panel [data-state="empty"]')).toBeVisible();
  await expectAccessible(page, 'signed-in /feed following');

  await nav(page).getByRole('link', { name: 'My profile' }).click();
  await settled(page, `@${carol.handle}`);
  await expectAccessible(page, 'signed-in own profile');

  await page.goto(`/u/${bob.did}`);
  await settled(page, `@${bob.handle}`);
  await expect(page.locator('.follow-status')).toHaveText('Not following');
  await expectAccessible(page, 'signed-in /u/bob with follow control');
  for (const window of ['Last 7 days', 'Last 30 days', 'Last 365 days']) {
    await page.getByRole('tab', { name: window }).click();
    await expect(page.getByRole('tab', { name: window })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
  }
  await expectAccessible(page, 'signed-in /u/bob 365d window');

  await nav(page).getByRole('link', { name: 'Add scrobble' }).click();
  await settled(page, 'Add a scrobble');
  await expectAccessible(page, 'signed-in /scrobble');
  await page.getByLabel('Listened at').fill('');
  await page.getByRole('button', { name: 'Publish scrobble' }).click();
  await expect(page.locator('[data-field-error]')).toHaveCount(3); // artist, track, listenedAt
  await expect(page.getByLabel('Artist')).toHaveAttribute('aria-invalid', 'true');
  await expectAccessible(page, 'signed-in /scrobble with field errors');
  expect(await pdsListRecords(carol, `${net.prefix}.scrobble`)).toEqual([]); // nothing was sent

  await nav(page).getByRole('link', { name: 'Settings' }).click();
  await settled(page, 'Settings');
  await expect(page.locator('[data-indexing="enabled"]')).toBeVisible({ timeout: 30_000 });
  await expectAccessible(page, 'signed-in /settings');
  await page.getByRole('button', { name: 'Stop indexing…' }).click();
  await expect(page.locator('fieldset[data-confirm="stop-indexing"]')).toBeVisible();
  await expectAccessible(page, 'signed-in /settings stop-indexing confirmation');
  await page.getByRole('button', { name: 'Cancel' }).click();

  await page.goto('/signin');
  await settled(page, 'Sign in');
  await expectAccessible(page, 'signed-in /signin');

  // Negative control: the same check does report a serious violation (a
  // button without an accessible name) when one is present.
  await page.evaluate(() => {
    const control = document.createElement('button');
    control.type = 'button';
    document.getElementById('main')?.append(control);
  });
  expect((await seriousViolations(page)).some((v) => v.startsWith('button-name (critical)'))).toBe(true);
});

test('Tab and Enter reach every navigation destination with visible focus', async ({ page, request }) => {
  test.setTimeout(180_000);
  // Skip link first: Enter moves focus to <main>.
  await page.goto('/feed');
  await settled(page, 'Feed');
  await page.keyboard.press('Tab');
  await expectVisibleFocus(page, 'skip link');
  expect((await focusState(page))?.name).toBe('Skip to main content');
  await page.keyboard.press('Enter');
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('main');

  const visit = async (name: string, path: string, title: string | RegExp, state: string) => {
    await page.goto('/feed');
    await settled(page, 'Feed');
    const link = nav(page).getByRole('link', { name, exact: true });
    await tabTo(page, link, `${state} nav "${name}"`);
    await page.keyboard.press('Enter');
    await page.waitForURL((u) => u.pathname === path);
    await settled(page, title);
    await expect(link).toHaveAttribute('aria-current', 'page');
    // After a client-side navigation focus starts at the new screen.
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('main');
  };

  // The brand link and the anonymous destinations.
  await page.goto('/signin');
  await settled(page, 'Sign in');
  await tabTo(page, page.getByRole('link', { name: 'atmusic' }), 'brand link');
  await page.keyboard.press('Enter');
  await page.waitForURL((u) => u.pathname === '/feed');
  await settled(page, 'Feed');
  await visit('Settings', '/settings', 'Settings', 'anonymous');
  await visit('Sign in', '/signin', 'Sign in', 'anonymous');
  await page.goto('/signin');
  await settled(page, 'Sign in');
  const feedLink = nav(page).getByRole('link', { name: 'Feed', exact: true });
  await tabTo(page, feedLink, 'anonymous nav "Feed"');
  await page.keyboard.press('Enter');
  await page.waitForURL((u) => u.pathname === '/feed');
  await settled(page, 'Feed');

  // Signed-in destinations.
  await signIn(page, request, carol);
  await visit('My profile', `/u/${carol.did}`, `@${carol.handle}`, 'signed-in');
  await visit('Add scrobble', '/scrobble', 'Add a scrobble', 'signed-in');
  await visit('Settings', '/settings', 'Settings', 'signed-in');
  await page.goto('/settings');
  await settled(page, 'Settings');
  await tabTo(page, nav(page).getByRole('link', { name: 'Feed', exact: true }), 'signed-in nav "Feed"');
  await page.keyboard.press('Enter');
  await page.waitForURL((u) => u.pathname === '/feed');
  await settled(page, 'Feed');
});

test('keyboard-only journey reaches sign-in, scrobble submit, window tabs, follow and sign-out with visible focus', async ({
  page,
  request,
}) => {
  test.setTimeout(240_000);
  await page.goto('/feed');
  await settled(page, 'Feed');

  // Sign in.
  await tabTo(page, nav(page).getByRole('link', { name: 'Sign in' }), 'nav "Sign in"');
  await page.keyboard.press('Enter');
  await settled(page, 'Sign in');
  await tabTo(page, page.getByLabel('Your handle'), 'handle field');
  await page.keyboard.type(carol.handle);
  await tabTo(page, page.getByRole('button', { name: 'Sign in' }), 'sign-in button');
  await page.keyboard.press('Enter');
  await authorizeOnFixtureAs(page, carol);
  await page.waitForURL((u) => u.pathname === '/feed');
  await expect(nav(page).getByRole('link', { name: 'Settings' })).toBeVisible();
  await expect.poll(() => profileStatus(request, carol.did), { timeout: 60_000 }).toBe(200);

  // Submit a scrobble.
  await tabTo(page, nav(page).getByRole('link', { name: 'Add scrobble' }), 'nav "Add scrobble"');
  await page.keyboard.press('Enter');
  await settled(page, 'Add a scrobble');
  await tabTo(page, page.getByLabel('Artist'), 'artist field');
  await page.keyboard.type('Kate Bush');
  await tabTo(page, page.getByLabel('Track'), 'track field');
  const trackTitle = 'W'.repeat(20);
  await page.keyboard.type(trackTitle);
  await tabTo(page, page.getByLabel('Album (optional)'), 'album field');
  await page.keyboard.type('Hounds of Love');
  const listenedAt = page.getByLabel('Listened at');
  await tabTo(page, listenedAt, 'listened-at field');
  const validLocalDateTime = toLocalInput(net.fixtureNowMs - 60_000, 'UTC').slice(0, 16);
  await listenedAt.fill(validLocalDateTime);
  await expect(listenedAt).toHaveValue(validLocalDateTime);
  await tabTo(page, page.getByRole('button', { name: 'Publish scrobble' }), 'publish button');
  await page.keyboard.press('Enter');
  const submitted = page.locator('li[data-op-id]').filter({ hasText: trackTitle }).locator('.op-status');
  await expect(submitted).toHaveAttribute('data-op-state', 'indexed', { timeout: 60_000 });
  const desktopSize = page.viewportSize()!;
  await page.setViewportSize({ width: 320, height: 700 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await page.setViewportSize(desktopSize);
  const records = await pdsListRecords(carol, `${net.prefix}.scrobble`);
  expect(records.map((r) => r.value.track)).toEqual([trackTitle]);
  const history = await request.get(`/api/v1/users/${enc(carol.did)}/scrobbles`);
  expect(((await history.json()) as { items: Array<{ uri: string }> }).items.map((s) => s.uri)).toEqual([
    records[0]?.uri,
  ]);

  // Statistics windows: Tab into the tab list (roving tabindex), arrows between tabs.
  await tabTo(page, nav(page).getByRole('link', { name: 'My profile' }), 'nav "My profile"');
  await page.keyboard.press('Enter');
  await settled(page, `@${carol.handle}`);
  await tabTo(page, page.getByRole('tab', { name: 'All time' }), 'stats tab "All time"');
  for (const [label, window] of [
    ['Last 7 days', '7d'],
    ['Last 30 days', '30d'],
  ] as const) {
    await page.keyboard.press('ArrowRight');
    const tab = page.getByRole('tab', { name: label });
    await expect(tab).toBeFocused();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expectVisibleFocus(page, `stats tab "${label}"`);
    await expect(page.locator(`.stats-body[data-window="${window}"] [data-total="scrobbles"]`)).toHaveText('1');
  }

  // Follow (and unfollow) bob, reached from the global feed.
  await tabTo(page, nav(page).getByRole('link', { name: 'Feed', exact: true }), 'nav "Feed"');
  await page.keyboard.press('Enter');
  await settled(page, 'Feed');
  await tabTo(
    page,
    page.getByRole('list', { name: 'Recent scrobbles' }).locator(`li[data-uri="${net.seeded.bobScrobble}"] a.actor`),
    "bob's profile link",
  );
  await page.keyboard.press('Enter');
  await settled(page, `@${bob.handle}`);
  await expect(page.locator('.follow-status')).toHaveText('Not following');
  await tabTo(page, page.getByRole('button', { name: 'Follow', exact: true }), 'follow button');
  await page.keyboard.press('Enter');
  await expect(page.locator('.follow-status')).toHaveText('Following (confirmed)', { timeout: 60_000 });
  const following = await request.get(`/api/v1/users/${enc(carol.did)}/following`);
  expect(((await following.json()) as { items: Array<{ subject: string }> }).items.map((f) => f.subject)).toEqual([
    bob.did,
  ]);
  await tabTo(page, page.getByRole('button', { name: 'Unfollow' }), 'unfollow button');
  await page.keyboard.press('Space');
  await expect(page.locator('.follow-status')).toHaveText('Not following (unfollow confirmed)', { timeout: 60_000 });
  expect(await pdsListRecords(carol, `${net.prefix}.follow`)).toEqual([]);

  // Sign out.
  await tabTo(page, nav(page).getByRole('link', { name: 'Settings' }), 'nav "Settings"');
  await page.keyboard.press('Enter');
  await settled(page, 'Settings');
  await tabTo(page, page.getByRole('button', { name: 'Sign out' }), 'sign-out button');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-state="signed-out"]')).toBeVisible({ timeout: 30_000 });
  await expect(nav(page).getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect(nav(page).getByRole('link', { name: 'My profile' })).toHaveCount(0);
});

test('removing access works from the keyboard, fits a narrow phone and passes axe in every state', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  await signIn(page, request, carol);
  await nav(page).getByRole('link', { name: 'Settings' }).click();
  await settled(page, 'Settings');
  const question = page.locator('fieldset[data-confirm="remove-access"]');
  const open = page.getByRole('button', { name: 'Remove this server’s access…' });
  const check = async (label: string) => {
    const size = page.viewportSize()!;
    for (const width of [size.width, 320]) {
      await page.setViewportSize({ width, height: size.height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth), `${label} at ${width} px`).toBe(width);
      await expectAccessible(page, `${label} at ${width} px`);
    }
    await page.setViewportSize(size);
  };

  await tabTo(page, open, 'remove-access button');
  await page.keyboard.press('Enter');
  await expect(question.locator('legend')).toBeFocused();
  await check('the question');
  await tabTo(page, question.getByRole('button', { name: 'Cancel' }), 'cancel button');
  await page.keyboard.press('Enter');
  await expect(question).toHaveCount(0);
  await expect(open).toBeFocused();

  await page.keyboard.press('Enter');
  await page.route('**/api/v1/account/connection', (route) => route.abort('connectionreset'), { times: 1 });
  await tabTo(page, question.getByRole('button', { name: 'Remove access' }), 'confirm button');
  await page.keyboard.press('Enter');
  await expect(question.getByRole('alert')).toContainText('It is not confirmed that access was removed.');
  const retry = question.getByRole('button', { name: 'Try again' });
  await expect(retry).toBeFocused();
  await check('the failure');

  await retry.focus();
  await page.keyboard.press('Enter');
  await page.waitForURL((u) => u.pathname === '/feed');
  await settled(page, 'Feed');
  await expect(page.locator('.site-header [role="status"]')).toContainText('you are signed out');
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('main');
  await check('the result');
});
