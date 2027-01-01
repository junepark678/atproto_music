import { SESSION_DID_HEADER } from '@atmusic/core/api-types';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { chromium } from '@playwright/test';
import { account, authorizeOnFixtureAs, type E2eAccount, portsFromEnv, readNetwork } from '../../scripts/e2e/dev-env';
import { E2E_LISTENBRAINZ_USER } from '../../scripts/e2e/fixture-world';
import { expect, test } from './fixtures';

const DRAFT = 'alice-draft';
const contextOptions = { baseURL: 'https://music.e2e.test', ignoreHTTPSErrors: true, timezoneId: 'UTC' };

async function signIn(page: Page, who: E2eAccount): Promise<void> {
  await page.goto('/signin');
  await page.getByLabel('Your handle').fill(who.handle);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await authorizeOnFixtureAs(page, who);
  await page.waitForURL((url) => url.pathname === '/feed');
}

const history = (page: Page) => page.getByText(`for ${E2E_LISTENBRAINZ_USER}`).first();

/** Carol is the account with import history; alice has none. */
async function ensureCarolHistory(page: Page): Promise<void> {
  await page.goto('/settings/imports');
  await expect(history(page).or(page.getByText('No imports yet.'))).toBeVisible();
  if (await history(page).isVisible()) return;
  await page.getByLabel('Service').selectOption('listenbrainz');
  await page.getByLabel('Username').fill(E2E_LISTENBRAINZ_USER);
  await page.getByRole('button', { name: 'Start import' }).click();
  await expect(history(page)).toBeVisible();
}

/** Alice's imports page with an unfinished draft, recording whether another account's history ever joins it. */
async function openAliceDraft(page: Page): Promise<void> {
  await page.goto('/settings/imports');
  await expect(page.getByText('No imports yet.')).toBeVisible();
  await page.getByLabel('Username').fill(DRAFT);
  await page.evaluate(
    ([user, draft]) => {
      const seen = { mixed: false, restored: false };
      Object.assign(window, { seen });
      new MutationObserver(() => {
        const input = document.querySelector<HTMLInputElement>('#import-username');
        if (input?.value === draft && document.body.textContent?.includes(`for ${user}`)) seen.mixed = true;
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
      window.addEventListener('pageshow', (event) => {
        seen.restored ||= event.persisted;
      });
    },
    [E2E_LISTENBRAINZ_USER, DRAFT],
  );
}
const seen = (page: Page) =>
  page.evaluate(() => (window as unknown as { seen?: { mixed: boolean; restored: boolean } }).seen);

const sessions = new Map<string, ReturnType<BrowserContext['cookies']>>();
/** `who`'s session, which no test ends. The server limits sign-ins, so one serves the whole file. */
function cookiesOf(browser: Browser, who: 'alice' | 'carol') {
  const cookies =
    sessions.get(who) ??
    (async () => {
      const context = await browser.newContext(contextOptions);
      const page = await context.newPage();
      await signIn(page, account(readNetwork(), who));
      if (who === 'carol') await ensureCarolHistory(page);
      const found = await context.cookies();
      await context.close();
      return found;
    })();
  sessions.set(who, cookies);
  return cookies;
}

test('a second tab signing in as another account replaces the first tab’s imports and draft together', async ({
  browser,
  context,
  page,
}) => {
  const network = readNetwork();
  await cookiesOf(browser, 'carol');
  await signIn(page, account(network, 'alice'));
  await openAliceDraft(page);

  const second = await context.newPage();
  await second.goto('/settings');
  await second.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(second.getByRole('link', { name: 'Sign in' }).first()).toBeVisible();
  await signIn(second, account(network, 'carol'));

  // The sign-in is announced, so a first tab still visible beside this one needs no focus.
  await expect(history(page)).toBeVisible();
  await expect(page.getByLabel('Username')).toHaveCount(0);
  expect(await seen(page)).toEqual({ mixed: false, restored: false });
});

test('returning by focus or visibility after the cookie changed never shows both accounts', async ({
  browser,
  context,
  page,
}) => {
  const cookies = await cookiesOf(browser, 'carol');
  await signIn(page, account(readNetwork(), 'alice'));
  const aliceCookies = await context.cookies();

  for (const event of ['focus', 'visibilitychange'] as const) {
    await context.addCookies(aliceCookies);
    await openAliceDraft(page);
    await context.addCookies(cookies);
    await page.evaluate((name) => (name === 'focus' ? window : document).dispatchEvent(new Event(name)), event);
    await expect(history(page)).toBeVisible();
    await expect(page.getByLabel('Username')).toHaveCount(0);
    expect(await seen(page), event).toEqual({ mixed: false, restored: false });
  }
});

/** Holds the session checks that follow, until the returned function answers them: truly, or with `status`. */
async function holdSessionChecks(page: Page) {
  const gate = Promise.withResolvers<number | undefined>();
  let holding = true;
  await page.route('**/api/v1/auth/session', async (route) => {
    const status = holding ? await gate.promise : undefined;
    await (status === undefined ? route.continue() : route.fulfill({ status }));
  });
  return (status?: number) => {
    holding = false;
    gate.resolve(status);
  };
}
const comeBack = (page: Page) => page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
/** Alice's credentials page, scrolled, with a one-time password on it and part of a draft label selected. */
async function openOneTimePassword(browser: Browser, page: Page) {
  await page.context().addCookies(await cookiesOf(browser, 'alice'));
  await page.setViewportSize({ width: 900, height: 420 });
  await page.goto('/settings/credentials');
  await page.getByLabel('Label').first().fill('gate test');
  await page.getByRole('button', { name: 'Create app password' }).click();
  await expect(page.getByLabel('App password', { exact: true })).toBeVisible();
  await page.getByLabel('Label').first().fill(DRAFT);
  await page.evaluate(() => {
    document.querySelector<HTMLInputElement>('#credential-label')!.setSelectionRange(2, 5);
    window.scrollTo(0, 160);
  });
}
const layout = (page: Page) =>
  page.evaluate(() => ({
    scroll: window.scrollY,
    height: document.documentElement.scrollHeight,
    boxes: [...document.querySelectorAll('main h1, main h2, main input, main button:not([role=alert] *)')].map(
      (element) => JSON.stringify(element.getBoundingClientRect()),
    ),
  }));

test('a return to the tab hides private content in place, and the same session gets everything back', async ({
  browser,
  page,
}) => {
  await openOneTimePassword(browser, page);
  const secret = page.getByLabel('App password', { exact: true });
  const before = await layout(page);
  expect(before.scroll).toBe(160);
  const answer = await holdSessionChecks(page);
  const atFirstFrame = await page.evaluate(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise(requestAnimationFrame);
    return [...document.querySelectorAll('main :is(h1, input, button)')].map((e) => getComputedStyle(e).visibility);
  });
  expect(new Set(atFirstFrame)).toEqual(new Set(['hidden']));
  await expect(secret).toBeHidden();
  await expect(page.getByRole('main').getByRole('textbox')).toHaveCount(0);
  await expect(page.getByText('Checking your sign-in…')).toBeInViewport();
  expect(await layout(page)).toEqual(before);
  await page.locator('#credential-label').evaluate((input: HTMLInputElement) => input.focus());
  await expect(page.locator('#credential-label')).not.toBeFocused();

  answer();
  await expect(secret).toBeVisible();
  await expect(page.locator('#credential-label')).toBeFocused();
  await expect(page.locator('#credential-label')).toHaveValue(DRAFT);
  expect(
    await page
      .locator('#credential-label')
      .evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd]),
  ).toEqual([2, 5]);
  expect(await layout(page)).toEqual(before);
});

test('a failed check keeps private content hidden, and a retry shows only the account it finds', async ({
  browser,
  context,
  page,
}) => {
  const cookies = await cookiesOf(browser, 'carol');
  await openOneTimePassword(browser, page);
  await context.addCookies(cookies);
  const answer = await holdSessionChecks(page);
  await comeBack(page);
  answer(503);
  await expect(page.getByText('Your sign-in could not be checked.')).toBeInViewport();
  await expect(page.getByLabel('App password', { exact: true })).toBeHidden();
  await expect(page.locator('#credential-label')).toBeHidden();
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('heading', { name: 'App passwords' })).toBeVisible();
  await expect(page.getByLabel('App password', { exact: true })).toHaveCount(0);
  await expect(page.locator('#credential-label')).toHaveCount(0);
});

/** Alice's follow of bob, a scrobble and a change to an indexed one, all still on their way. */
const operations = (network: ReturnType<typeof readNetwork>) => {
  const { did } = account(network, 'alice');
  const scrobble = `at://${did}/${network.prefix}.scrobble`;
  const row = { did, state: 'queued', dueAt: 1, attempts: 1, notified: true, polls: 0, createdAt: 1, updatedAt: 1 };
  return [
    { ...row, id: 'op-1', seq: 1, kind: 'follow_create', uri: 'at://f', subject: account(network, 'bob').did },
    {
      ...row,
      id: 'op-2',
      seq: 2,
      kind: 'scrobble_create',
      uri: `${scrobble}/pending`,
      record: { artist: 'Nobody', track: 'Pending Track', listenedAt: '2026-01-15T11:00:00Z' },
    },
    { ...row, id: 'op-3', seq: 3, kind: 'scrobble_create', uri: `${scrobble}/own`, state: 'published' },
  ];
};

/** Answers the public reads as `viewer` gets them: only alice sees her unshared track and what her friends play. */
async function stubPublicReads(page: Page, viewer: { name: 'alice' | 'carol' | null }) {
  const network = readNetwork();
  const byDid = new Map(network.accounts.map((who) => [who.did, who]));
  const at = '2026-01-15T12:00:00Z';
  const started = Date.now() - 5_405_000;
  const indexing = { state: 'current', caughtUp: true, lastIndexedAt: at, lagSeconds: 0 };
  const scrobble = (name: 'alice' | 'bob', rkey: string, track: string) => ({
    uri: `at://${account(network, name).did}/${network.prefix}.scrobble/${rkey}`,
    cid: 'bafyreieogjytekr7rpqty3rtkfjjglj35ub2ipqjh6ftn7rbxwqe5242jq',
    did: account(network, name).did,
    handle: account(network, name).handle,
    revision: '3mfixture',
    artist: 'Somebody',
    track,
    listenedAt: at,
    createdAt: at,
    indexedAt: at,
  });
  const playing = (track: string, shared?: boolean) => ({
    artist: 'Nobody',
    track,
    // Early in a minute, so that the time it has played reads the same throughout a test.
    startedAt: new Date(started).toISOString(),
    updatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    source: 'listenbrainz',
    ...(shared === undefined ? {} : { shared }),
  });
  const own = scrobble('alice', 'own', 'Own Track');
  const answer = (path: string) => {
    const user = byDid.get(decodeURIComponent(/^\/api\/v1\/users\/([^/]+)\//.exec(path)?.[1] ?? ''));
    const serverTime = new Date().toISOString();
    const isAlice = viewer.name === 'alice';
    const page = (items: unknown[]) => ({ items, nextCursor: null, asOf: at, indexing });
    if (path === '/api/v1/feed') return page([own, scrobble('bob', 'public', 'Public Track')]);
    if (path === '/api/v1/feed/now-playing') {
      const { did, handle } = account(network, 'bob');
      return { items: isAlice ? [{ did, handle, nowPlaying: playing('Friend Track') }] : [], serverTime };
    }
    if (path.startsWith('/api/v1/operations/')) return null;
    if (path.endsWith('/now-playing'))
      return {
        nowPlaying: isAlice && user?.name === 'alice' ? playing('Unshared Track', false) : null,
        serverTime,
      };
    if (path.endsWith('/scrobbles'))
      return page(user?.name === 'alice' ? [own] : [scrobble('bob', 'public', 'Public Track')]);
    if (path.endsWith('/following')) return page([]);
    if (path.endsWith('/stats'))
      return {
        did: user?.did,
        window: 'all',
        asOf: at,
        totalScrobbles: 0,
        distinctArtists: 0,
        distinctTracks: 0,
        topArtists: [],
        topTracks: [],
        topAlbums: [],
      };
    if (path.endsWith('/profile'))
      return {
        did: user?.did,
        handle: user?.handle,
        joinedAt: at,
        indexedAt: at,
        totalScrobbles: 1,
        followerCount: 0,
        followingCount: 0,
        indexing,
      };
    return undefined;
  };
  await page.route(/\/api\/v1\/(feed|users|operations)\b/, (route) => {
    const json = answer(new URL(route.request().url()).pathname);
    if (json === undefined) return route.continue();
    const headers = viewer.name === null ? {} : { [SESSION_DID_HEADER]: account(network, viewer.name).did };
    return json === null ? route.fulfill({ status: 503 }) : route.fulfill({ headers, json });
  });
}

/** What assistive technology gets from the page. */
async function exposed(page: Page) {
  const lines = (await page.locator('body').ariaSnapshot()).split('\n');
  const main = lines.findIndex((line) => line.startsWith('- main'));
  return { header: lines.slice(0, main).join('\n'), main: lines.slice(main).join('\n') };
}
const RETRY = [
  '  - alert:',
  '    - paragraph: Your sign-in could not be checked.',
  '    - paragraph: What belongs to your account stays hidden until it can be.',
  '    - button "Try again"',
];
const publicLayout = (page: Page) =>
  page.evaluate(() => ({
    scroll: window.scrollY,
    boxes: [...document.querySelectorAll('header, h1, h2, .tabs, .scrobble-row, .load-more, .stats, footer')].map(
      (element) => JSON.stringify(element.getBoundingClientRect()),
    ),
  }));

const PRIVATE_TEXT = [
  'Unshared Track',
  'Only you can see this',
  'Friend Track',
  'Not in the index yet',
  'Pending Track',
  'waiting for the index',
  'queued',
  'Delete',
];
for (const [name, path, mine] of [
  ['the feed', () => '/feed', ['Unshared Track', 'Friend Track', 'waiting for the index', 'Delete']],
  [
    'one’s own profile',
    () => `/u/${account(readNetwork(), 'alice').did}`,
    ['Unshared Track', 'Pending Track', 'waiting for the index', 'Delete'],
  ],
  ['another profile', () => `/u/${account(readNetwork(), 'bob').did}`, ['Follow queued']],
] as const)
  test(`on ${name}, only what everyone may see stays in sight until the session is confirmed`, async ({
    browser,
    context,
    page,
  }) => {
    const network = readNetwork();
    const carol = await cookiesOf(browser, 'carol');
    const stranger = await (await browser.newContext(contextOptions)).newPage();
    await stubPublicReads(stranger, { name: null });
    await stranger.goto(path());
    await expect(stranger.locator('.scrobble-row').last()).toBeVisible();
    await expect(stranger.getByText('Loading')).toHaveCount(0);
    await stranger.evaluate(() => document.querySelector('[data-state="signin-required"]')?.remove());
    const everyone = (await exposed(stranger)).main;
    await stranger.context().close();

    await context.addCookies(await cookiesOf(browser, 'alice'));
    const viewer: Parameters<typeof stubPublicReads>[1] = { name: 'alice' };
    await stubPublicReads(page, viewer);
    await page.addInitScript(
      ([key, rows]) => sessionStorage.setItem(key!, rows!),
      [`atmusic:server-operations:${account(network, 'alice').did}`, JSON.stringify(operations(network))],
    );
    await page.goto(path());
    for (const text of mine) await expect(page.getByText(text).first()).toBeVisible();
    await expect(page.locator('.session-identity')).toHaveText('Signed in as @alice.test');
    await expect(page.getByText(/Loading|could not be loaded/)).toHaveCount(0);
    const confirm = page.getByRole('button', { name: 'Confirm delete' });
    const deletable = (mine as readonly string[]).includes('Delete');
    if (deletable) {
      await page.getByRole('button', { name: 'Delete “Own Track”' }).click();
      await confirm.focus();
    }
    const before = { exposed: await exposed(page), layout: await publicLayout(page) };
    const expectBack = async () => {
      await expect(page.locator('.session-identity')).toBeVisible();
      if (deletable) await expect(confirm).toBeFocused();
      expect({ exposed: await exposed(page), layout: await publicLayout(page) }).toEqual(before);
    };
    /** Returns to the tab and names the private text drawn in any frame from then on. */
    const watchReturn = () =>
      page.evaluate(
        ([did, ...words]) => {
          const drawn = new Set<string>();
          Object.assign(window, { drawn });
          const frame = () => {
            const main = document.querySelector('main')!.innerText;
            for (const word of words) if (main.includes(word)) drawn.add(word);
            const header = document.querySelector('header')!;
            if (header.innerText.includes('@alice.test')) drawn.add('handle');
            const link = header.querySelector(`[href="/u/${did}"]`);
            if (link !== null && getComputedStyle(link).visibility === 'visible') drawn.add('profile link');
            requestAnimationFrame(frame);
          };
          document.dispatchEvent(new Event('visibilitychange'));
          requestAnimationFrame(frame);
        },
        [account(network, 'alice').did, ...PRIVATE_TEXT],
      );
    const drawn = () => page.evaluate(() => [...(window as unknown as { drawn: Set<string> }).drawn]);
    const expectPublicOnly = async (notice: string[] = []) => {
      const now = await exposed(page);
      expect(now.main).toBe(everyone.replace('- main:', ['- main:', ...notice].join('\n')));
      for (const word of ['alice', 'My profile', 'Settings', 'Add scrobble']) expect(now.header).not.toContain(word);
      expect(await drawn()).toEqual([]);
    };

    let answer = await holdSessionChecks(page);
    await watchReturn();
    await expect(page.locator('.session-identity')).toBeHidden();
    await expectPublicOnly();
    expect(await publicLayout(page)).toEqual(before.layout);
    answer();
    await expectBack();

    answer = await holdSessionChecks(page);
    await watchReturn();
    answer(503);
    const retry = page.getByRole('button', { name: 'Try again' });
    await expect(retry).toBeInViewport();
    await expectPublicOnly(RETRY);
    await retry.click();
    await expectBack();

    answer = await holdSessionChecks(page);
    await context.addCookies(carol);
    viewer.name = 'carol';
    await watchReturn();
    answer();
    await expect(page.locator('.session-identity')).toHaveText('Signed in as @carol.test');
    await page.waitForTimeout(300);
    expect(await drawn()).toEqual([]);
  });

test('the click that focuses a window in sight is kept, and sent only once its session is confirmed', async ({
  browser,
  context,
  page,
}) => {
  const cookies = await cookiesOf(browser, 'carol');
  await openOneTimePassword(browser, page);
  const writes: number[] = [];
  page.on('response', (response) => {
    if (response.request().method() === 'POST') writes.push(response.status());
  });
  const create = page.getByRole('button', { name: 'Create app password' });
  const focusByClick = async () => {
    await page.evaluate(() => {
      const refocus = () => {
        window.dispatchEvent(new Event('blur'));
        window.dispatchEvent(new Event('focus'));
      };
      document.addEventListener('mousedown', refocus, { once: true, capture: true });
    });
    await create.click();
    await expect(create).toBeDisabled();
    await expect(page.locator('#credential-label')).toBeVisible();
    await page.waitForTimeout(300);
  };

  let answer = await holdSessionChecks(page);
  await focusByClick();
  expect(writes).toEqual([]);
  answer();
  await expect(create).toBeDisabled();
  await expect.poll(() => writes).toEqual([201]);

  await page.locator('#credential-label').fill(DRAFT);
  answer = await holdSessionChecks(page);
  await context.addCookies(cookies);
  await focusByClick();
  answer();
  await expect(page.locator('#credential-label')).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(writes).toEqual([201]);
});

test('import polling runs while visible, stops while hidden, catches up once, and ends with the import', async ({
  page,
}) => {
  const alice = account(readNetwork(), 'alice');
  await signIn(page, alice);
  let state = 'fetching';
  let reads = 0;
  await page.route('**/api/v1/imports', (route) => {
    reads += 1;
    return route.fulfill({
      headers: { [SESSION_DID_HEADER]: alice.did },
      json: {
        items: [
          {
            id: 'job-1',
            source: 'listenbrainz_api',
            remoteUser: 'alice',
            state,
            fetched: 1,
            staged: 1,
            duplicates: 0,
            invalid: 0,
            written: 0,
            failed: 0,
            etaSeconds: null,
            error: null,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
      },
    });
  });
  const show = (visible: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: !value });
      document.dispatchEvent(new Event('visibilitychange'));
    }, visible);

  await page.goto('/settings/imports');
  await expect.poll(() => reads).toBeGreaterThanOrEqual(2);
  await show(false);
  await page.waitForTimeout(300);
  const whileHidden = reads;
  await page.waitForTimeout(6_000);
  expect(reads).toBe(whileHidden);

  state = 'done';
  await show(true);
  await expect(page.getByText('listenbrainz api import: done')).toBeVisible();
  await page.waitForTimeout(6_000);
  expect(reads).toBe(whileHidden + 1);
});

test('a page restored from the back/forward cache reads once and follows the cookie’s account', async () => {
  // The headless shell has no back/forward cache, and Playwright turns it off by default.
  const browser = await chromium.launch({
    channel: 'chromium',
    ignoreDefaultArgs: ['--disable-back-forward-cache'],
    proxy: { server: `http://127.0.0.1:${portsFromEnv().proxy}`, bypass: '127.0.0.1' },
  });
  try {
    const cookies = await cookiesOf(browser, 'carol');
    const context = await browser.newContext(contextOptions);
    const page = await context.newPage();
    await signIn(page, account(readNetwork(), 'alice'));
    await openAliceDraft(page);
    let reads: string[] = [];
    page.on('request', (request) => reads.push(new URL(request.url()).pathname));
    const leaveAndReturn = async () => {
      await page.goto('/health/live');
      reads = [];
      await page.evaluate(() => window.history.back());
      await expect.poll(async () => (await seen(page))?.restored).toBe(true);
      await expect.poll(() => reads).toEqual(['/api/v1/auth/session', '/api/v1/imports']);
      await page.waitForTimeout(500);
      expect(reads).toHaveLength(2);
    };

    await leaveAndReturn();
    await expect(page.getByLabel('Username')).toHaveValue(DRAFT);

    await page.goto('/health/live');
    await context.addCookies(cookies);
    await page.evaluate(() => window.history.back());
    await expect(history(page)).toBeVisible();
    await expect(page.getByLabel('Username')).toHaveCount(0);
    expect(await seen(page)).toEqual({ mixed: false, restored: true });
  } finally {
    await browser.close();
  }
});
