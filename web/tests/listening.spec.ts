// What a listener sees of the shared read-model fixture (docs/planning/TESTING.md)
// on the real Node stack: the feed's order across pages, the statistics of every
// window, and the three empty states (#116 feed_order, #117 profile_stats and
// empty_states). The expected values are TESTING.md's, never the API's answer.
//
// The listener accounts (scripts/e2e/dev-env.ts) carry the fixture's records.
// Nothing here writes, so the global feed also holds what other suites wrote.

import type { Locator, Page } from '@playwright/test';
import { account, type ListenerName, portsFromEnv, readNetwork, workerOrigin } from '../../scripts/e2e/dev-env';
import { expect, test } from './fixtures';

const net = readNetwork;
const uri = (name: ListenerName, rkey: string) => `at://${account(net(), name).did}/${net().prefix}.scrobble/${rkey}`;

test.beforeAll(async () => {
  const origin = workerOrigin(portsFromEnv());
  const totals: Array<[ListenerName, number]> = [
    ['listener-alice', 7],
    ['listener-bob', 1],
    ['listener-carol', 1],
    ['listener-empty', 0],
    ['listener-single', 1],
  ];
  for (const [name, total] of totals) {
    const { did, handle } = account(net(), name);
    const notify = await fetch(`${origin}/api/v1/notify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ did }),
    });
    expect(notify.status, name).toBe(202);
    await expect
      .poll(async () => (await fetch(`${origin}/api/v1/users/${encodeURIComponent(did)}/profile`)).json(), {
        timeout: 60_000,
      })
      .toMatchObject({ did, handle, totalScrobbles: total });
  }
});

const uris = (list: Locator): Promise<string[]> =>
  list.locator(':scope > li').evaluateAll((items) => items.map((li) => li.getAttribute('data-uri') ?? ''));

async function openProfile(page: Page, name: ListenerName): Promise<void> {
  const { did, handle } = account(net(), name);
  await page.goto(`/u/${did}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(`@${handle}`);
  await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
}

test('the global feed keeps the server order of the TESTING.md records across pages without duplicates', async ({
  page,
}) => {
  const pages: string[][] = [];
  await page.route('**/api/v1/feed?*', async (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set('limit', '5');
    // A kept-alive connection of an earlier suite may be closed just as this read reuses it.
    const response = await route.fetch({ url: url.href, maxRetries: 2 });
    pages.push(((await response.json()) as { items: Array<{ uri: string }> }).items.map((item) => item.uri));
    await route.fulfill({ response });
  });
  await page.goto('/feed');
  const list = page.getByRole('list', { name: 'Recent scrobbles' });
  await expect(list.locator(':scope > li')).toHaveCount(5);
  const more = page.getByRole('button', { name: 'Load more' });
  for (let loaded = 1; (await more.count()) > 0; loaded++) {
    await more.click();
    await expect.poll(() => pages.length).toBe(loaded + 1);
    await expect(list.locator(':scope > li')).toHaveCount(pages.flat().length);
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
  }

  const expected = [
    uri('listener-bob', 'r09'),
    uri('listener-carol', 'r10'),
    ...['r07', 'r01', 'r02', 'r03', 'r04', 'r05', 'r06'].map((rkey) => uri('listener-alice', rkey)),
  ];
  const shown = await uris(list);
  expect(shown.filter((item) => expected.includes(item))).toEqual(expected);
  expect(shown).toEqual(pages.flat());
  expect(new Set(shown).size).toBe(shown.length);
  // The fixture's records really were split between pages.
  for (const index of [0, 1]) expect(pages[index]?.some((item) => expected.includes(item))).toBe(true);
});

interface Ranking {
  label: string;
  totals: [scrobbles: number, artists: number, tracks: number];
  artists: string[];
  tracks: string[];
  albums: string[];
}

/** TESTING.md "Exact statistics assertions", as the page words them. */
const WINDOWS: Record<string, Ranking> = {
  all: {
    label: 'All time',
    totals: [7, 3, 6],
    artists: ['Radiohead: 3 scrobbles', 'Björk: 2 scrobbles', 'Kate Bush: 2 scrobbles'],
    tracks: [
      'Jóga by Björk: 2 scrobbles',
      'Cloudbusting by Kate Bush: 1 scrobble',
      'Running Up That Hill by Kate Bush: 1 scrobble',
      'Karma Police by Radiohead: 1 scrobble',
      'No Surprises by Radiohead: 1 scrobble',
      'Weird Fishes by Radiohead: 1 scrobble',
    ],
    albums: [
      'Homogenic by Björk: 2 scrobbles',
      'OK Computer by Radiohead: 2 scrobbles',
      'Hounds of Love by Kate Bush: 1 scrobble',
      'In Rainbows by Radiohead: 1 scrobble',
    ],
  },
  '7d': {
    label: 'Last 7 days',
    totals: [4, 2, 3],
    artists: ['Björk: 2 scrobbles', 'Radiohead: 2 scrobbles'],
    tracks: [
      'Jóga by Björk: 2 scrobbles',
      'No Surprises by Radiohead: 1 scrobble',
      'Weird Fishes by Radiohead: 1 scrobble',
    ],
    albums: [
      'Homogenic by Björk: 2 scrobbles',
      'In Rainbows by Radiohead: 1 scrobble',
      'OK Computer by Radiohead: 1 scrobble',
    ],
  },
  '30d': {
    label: 'Last 30 days',
    totals: [5, 2, 4],
    artists: ['Radiohead: 3 scrobbles', 'Björk: 2 scrobbles'],
    tracks: [
      'Jóga by Björk: 2 scrobbles',
      'Karma Police by Radiohead: 1 scrobble',
      'No Surprises by Radiohead: 1 scrobble',
      'Weird Fishes by Radiohead: 1 scrobble',
    ],
    albums: [
      'Homogenic by Björk: 2 scrobbles',
      'OK Computer by Radiohead: 2 scrobbles',
      'In Rainbows by Radiohead: 1 scrobble',
    ],
  },
  '365d': {
    label: 'Last 365 days',
    totals: [6, 3, 5],
    artists: ['Radiohead: 3 scrobbles', 'Björk: 2 scrobbles', 'Kate Bush: 1 scrobble'],
    tracks: [
      'Jóga by Björk: 2 scrobbles',
      'Running Up That Hill by Kate Bush: 1 scrobble',
      'Karma Police by Radiohead: 1 scrobble',
      'No Surprises by Radiohead: 1 scrobble',
      'Weird Fishes by Radiohead: 1 scrobble',
    ],
    albums: [
      'Homogenic by Björk: 2 scrobbles',
      'OK Computer by Radiohead: 2 scrobbles',
      'In Rainbows by Radiohead: 1 scrobble',
    ],
  },
};

/** A ranked list's rows as `<name> by <artist>: <count>`, in document order. */
const ranking = (list: Locator): Promise<string[]> =>
  list.locator(':scope > li').evaluateAll((rows) =>
    rows.map((row) => {
      const count = row.querySelector('.ranked-count');
      const name = [...row.children].filter((part) => part !== count).map((part) => part.textContent?.trim());
      return `${name.join(' ')}: ${count?.textContent?.trim()}`;
    }),
  );

test('each statistics window of the TESTING.md listener shows its exact totals and rankings', async ({ page }) => {
  await openProfile(page, 'listener-alice');
  await expect(page.locator('[data-count="scrobbles"]')).toHaveText('7');
  for (const [window, want] of Object.entries(WINDOWS)) {
    await page.getByRole('tab', { name: want.label }).click();
    const body = page.locator(`.stats-body[data-window="${window}"]`);
    await expect(body.locator('[data-total="scrobbles"]'), window).toHaveText(String(want.totals[0]));
    await expect(body.locator('[data-total="artists"]'), window).toHaveText(String(want.totals[1]));
    await expect(body.locator('[data-total="tracks"]'), window).toHaveText(String(want.totals[2]));
    await expect(body.locator('.stats-asof'), window).toContainText(`${want.label}, as of Jan 15, 2026`);
    expect(await ranking(body.getByRole('list', { name: 'Top artists' })), `${window} artists`).toEqual(want.artists);
    expect(await ranking(body.getByRole('list', { name: 'Top tracks' })), `${window} tracks`).toEqual(want.tracks);
    expect(await ranking(body.getByRole('list', { name: 'Top albums' })), `${window} albums`).toEqual(want.albums);
  }
});

test('a listener without records, a period without albums and an unknown account each say so', async ({ page }) => {
  const main = page.getByRole('main');
  const noHistory = 'No scrobbles yet.';
  const noScrobbles = 'No scrobbles in this window.';
  const noAlbums = 'No album information in this window.';

  await openProfile(page, 'listener-empty');
  await expect(page.locator('[data-count="scrobbles"]')).toHaveText('0');
  await expect(main).toContainText(noHistory);
  await expect(main).toContainText(noScrobbles);
  await expect(main).not.toContainText(noAlbums);
  await expect(main.locator('.ranked-list')).toHaveCount(0);

  await openProfile(page, 'listener-single');
  await page.getByRole('tab', { name: 'Last 7 days' }).click();
  const week = page.locator('.stats-body[data-window="7d"]');
  await expect(week).toContainText(noAlbums);
  await expect(week.locator('.top-albums')).toHaveCount(0);
  await expect(week.locator('.top-tracks > li')).toContainText(['Running Up That Hill']);
  await expect(main).not.toContainText(noScrobbles);

  const unknown = `did:plc:${'z'.repeat(24)}`;
  const read = page.waitForResponse((response) => response.url().endsWith('/profile'));
  await page.goto(`/u/${unknown}`);
  expect((await read).status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Profile not found');
  await expect(main).toContainText('The index has no active account at this address.');
  await expect(main).not.toContainText('did:');
  for (const text of [noHistory, noScrobbles, noAlbums]) await expect(main).not.toContainText(text);
  await expect(main.locator('[data-count], [data-total], .stats, .scrobble-list, .follow-control')).toHaveCount(0);
});
