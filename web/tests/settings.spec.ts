import { readFileSync } from 'node:fs';
import type { APIRequestContext, Page } from '@playwright/test';
import { account, authorizeOnFixtureAs, type E2eAccount, pdsListRecords, readNetwork } from '../../scripts/e2e/dev-env';
import { E2E_LISTENBRAINZ_TOKEN, E2E_LISTENBRAINZ_USER } from '../../scripts/e2e/fixture-world';
import { toLocalInput } from '../src/components/format';
import { expect, pauseNodePump, resumeNodePump, test } from './fixtures';

let carol: E2eAccount;

test.beforeAll(() => {
  carol = account(readNetwork(), 'carol');
});

test('creating an app password, linking ListenBrainz with a fake token, and starting a ListenBrainz import with visible progress', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto('/signin');
  await page.getByLabel('Your handle').fill(carol.handle);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await authorizeOnFixtureAs(page, carol);
  await page.waitForURL((url) => url.pathname === '/feed');

  await page.goto('/settings/links');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Connected services');
  await expect(page.getByLabel('ListenBrainz user token')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect Last.fm' })).toBeVisible();
  await page.getByLabel('ListenBrainz user token').fill(E2E_LISTENBRAINZ_TOKEN);
  await page.getByRole('button', { name: 'Connect ListenBrainz' }).click();
  await expect(page.getByRole('status')).toHaveText('ListenBrainz connected.');
  await expect(page.locator('.link-status-pill')).toHaveText('Active');
  await expect(page.getByRole('button', { name: 'Disconnect ListenBrainz' })).toBeVisible();
  await expect(page.locator('.link-last-synced')).toContainText('Not yet');
  await expect(page.getByRole('checkbox', { name: 'Send scrobbles and loves' })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Send now playing' })).toBeChecked();
  const pullListenBrainz = page.getByRole('checkbox', { name: 'Bring in new scrobbles from ListenBrainz' });
  await expect(pullListenBrainz).toBeChecked();
  await pullListenBrainz.uncheck();
  await expect(pullListenBrainz).not.toBeChecked();

  await page.goto('/settings/imports');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Import listening history');
  await expect(page.getByLabel('Username')).toBeVisible();
  await expect(page.locator('input[type="file"]')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Import activity' })).toBeVisible();
  await page.getByLabel('Service').selectOption('listenbrainz');
  await page.getByLabel('Username').fill(E2E_LISTENBRAINZ_USER);
  await page.getByRole('button', { name: 'Start import' }).click();
  await expect(page.getByRole('progressbar', { name: /listenbrainz api import: .* progress/i })).toBeVisible();
  await expect(page.getByRole('status')).toContainText(/waiting_index|Estimated time remaining:/);

  await page.goto('/settings/credentials');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Credentials');
  const label = `e2e-${Date.now()}`;
  await page.getByLabel('Label', { exact: true }).first().fill(label);
  await page.getByRole('button', { name: 'Create app password' }).click();
  await expect(page.getByRole('heading', { name: 'Save this secret now' })).toBeVisible();
  const secret = await page.getByRole('textbox', { name: 'App password' }).inputValue();
  expect(secret.length).toBeGreaterThan(0);
  await page.getByRole('link', { name: 'Feed', exact: true }).click();
  await page.goto('/settings/credentials');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Credentials');
  await expect(page.getByRole('heading', { name: 'Save this secret now' })).toHaveCount(0);
  await expect(page.getByText(label)).toBeVisible();
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByText(label)).toHaveCount(0);

  await page.goto('/lastfm/authorize?api_key=unissued-test-key&cb=https%3A%2F%2Fclient.example%2Fcallback');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Authorize Last.fm application');
  await expect(page.getByText('Unverified application')).toBeVisible();
  await expect(page.locator('dd strong').last()).toHaveText('client.example');
  await expect(page.getByRole('button', { name: 'Deny' })).toBeFocused();
  await page.getByRole('button', { name: 'Deny' }).click();
  await expect(page.getByRole('status')).toHaveText('Authorization denied. This application was not given access.');
});

test('a time zone chosen signed out survives a reload and reaches the other open tab', async ({ page, context }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  const other = await context.newPage();
  for (const tab of [page, other]) {
    await tab.goto('/feed');
    const nav = tab.getByRole('navigation', { name: 'Primary' });
    await expect(nav.getByRole('link')).toHaveText(['Feed', 'Settings', 'Sign in']);
    for (const link of await nav.getByRole('link').all()) await expect(link).toBeInViewport();
    await nav.getByRole('link', { name: 'Settings' }).click();
    await expect(tab.getByLabel('Display time zone')).toHaveValue('auto');
    await expect(tab.getByText(/^Example: .* UTC$/)).toBeVisible();
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await page.getByLabel('Display time zone').selectOption('Asia/Tokyo');
  for (const tab of [page, other]) {
    await expect(tab.getByLabel('Display time zone')).toHaveValue('Asia/Tokyo');
    await expect(tab.getByText(/^Example: .* GMT\+9$/)).toBeVisible();
  }
  await page.reload();
  await expect(page.getByLabel('Display time zone')).toHaveValue('Asia/Tokyo');
});

test('a new app password survives another read of the same session and is gone once another tab signs out or in', async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const signIn = async (tab: typeof page) => {
    await tab.goto('/signin');
    await tab.getByLabel('Your handle').fill(carol.handle);
    await tab.getByRole('button', { name: 'Sign in' }).click();
    await authorizeOnFixtureAs(tab, carol);
    await tab.waitForURL((url) => url.pathname === '/feed');
  };
  await signIn(page);
  const secret = page.getByRole('textbox', { name: 'App password' });
  const create = async (label: string) => {
    await page.getByLabel('Label', { exact: true }).first().fill(label);
    await page.getByRole('button', { name: 'Create app password' }).click();
    await expect(secret).toHaveValue(/./);
    await expect(page.getByText(label)).toBeVisible();
  };
  const labels = [`e2e-sign-out-${Date.now()}`, `e2e-sign-in-${Date.now()}`] as const;

  await page.goto('/settings/credentials');
  await create(labels[0]);
  const value = await secret.inputValue();
  const read = page.waitForResponse((response) => response.url().endsWith('/api/v1/auth/session'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect((await read).status()).toBe(200);
  await page.evaluate(() => new Promise((done) => setTimeout(done, 200)));
  await expect(secret).toHaveValue(value);

  // The first tab gets no focus and no event from here on: the other tab tells it.
  const other = await context.newPage();
  await other.goto('/settings');
  await other.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(secret).toHaveCount(0);
  await expect(page.getByText(labels[0])).toHaveCount(0);

  await signIn(other);
  await expect(page.getByText(labels[0])).toBeVisible();
  await create(labels[1]);
  await context.clearCookies();
  await signIn(other);
  await expect(secret).toHaveCount(0);

  for (const label of labels) {
    await page.getByRole('listitem').filter({ hasText: label }).getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByText(label)).toHaveCount(0);
  }
});

async function signInAs(page: Page, who: E2eAccount): Promise<void> {
  await page.goto('/signin');
  await page.getByLabel('Your handle').fill(who.handle);
  // The suite can use up the ten sign-in attempts a minute, so a refused one is repeated.
  await expect(async () => {
    await page.getByLabel('Your handle').press('Enter');
    await page.waitForURL((url) => url.pathname !== '/signin', { timeout: 5_000 });
  }).toPass({ timeout: 60_000 });
  await authorizeOnFixtureAs(page, who);
  await expect(page.locator('.session-identity .handle')).toHaveText(`@${who.handle}`);
}

/** How many scrobbles the index has for an account, which it may first learn of from the sign-in. */
async function indexedCount(request: APIRequestContext, who: E2eAccount): Promise<number | undefined> {
  const response = await request.get(`/api/v1/users/${encodeURIComponent(who.did)}/profile`);
  return ((await response.json()) as { totalScrobbles?: number }).totalScrobbles;
}

/** Publishes a scrobble from the form and waits until its row shows `state`. */
async function publish(page: Page, track: string, state: 'indexed' | 'queued'): Promise<void> {
  await page.goto('/scrobble');
  await page.getByLabel('Artist').fill('Access Fixture Artist');
  await page.getByLabel('Track').fill(track);
  await page.getByLabel('Listened at').fill(toLocalInput(readNetwork().fixtureNowMs - 60_000, 'UTC').slice(0, 16));
  await page.getByRole('button', { name: 'Publish scrobble' }).click();
  await expect(page.locator('li[data-op-id]').filter({ hasText: track }).locator('.op-status')).toHaveAttribute(
    'data-op-state',
    state,
    { timeout: 60_000 },
  );
}

test.describe('the owner’s controls (#115)', () => {
  test.afterEach(resumeNodePump);

  test('disconnect_text: removing access says that public records remain, signs every tab out and leaves the record in the PDS', async ({
    page,
    context,
    request,
  }) => {
    test.setTimeout(180_000);
    const records = async (...tracks: string[]) =>
      (await pdsListRecords(carol, `${readNetwork().prefix}.scrobble`)).filter((record) =>
        tracks.includes(String(record.value.track)),
      );
    const stored = (tab: Page) => tab.evaluate(() => Object.keys(sessionStorage));
    await signInAs(page, carol);
    await publish(page, 'Stays Public', 'indexed');
    const [record] = await records('Stays Public');
    expect(record).toBeDefined();
    await pauseNodePump();
    await publish(page, 'Never Sent', 'queued');

    const other = await context.newPage();
    await other.goto('/scrobble');
    await other.getByLabel('Artist').fill('Half-typed');
    await expect.poll(() => stored(other)).toContain('atmusic:scrobble-draft');

    await page.goto('/settings');
    await page.getByRole('button', { name: 'Remove this server’s access…' }).click();
    const question = page.getByRole('group', { name: 'Remove this server’s access to your account?' });
    await expect(question).toContainText(
      'remain in your repository as public records, and this site keeps showing them',
    );
    await expect(question).toContainText('not sent to your repository yet, such as a queued scrobble, are dropped');
    await expect(question.getByRole('link', { name: /^Download your data/ })).toBeVisible();
    await expect(page.getByRole('main')).not.toContainText('did:');
    expect(await stored(page)).not.toEqual([]);
    await question.getByRole('button', { name: 'Remove access' }).click();

    await page.waitForURL((url) => url.pathname === '/feed');
    const said = page.getByText('This server’s access to your account was removed, and you are signed out.');
    await expect(said).toBeVisible();
    await expect(other.locator('[data-state="signin-required"]')).toBeVisible();
    await expect(other.getByLabel('Artist')).toHaveCount(0);
    for (const tab of [page, other]) {
      await expect(
        tab.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Sign in' }),
      ).toBeVisible();
      await expect(tab.locator('.session-identity')).toHaveCount(0);
      expect(await stored(tab)).toEqual([]);
    }
    expect((await context.cookies()).filter((cookie) => cookie.name.startsWith('__Host-atmusic'))).toEqual([]);
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Feed');
    await expect(said).toHaveCount(0);

    expect(await records('Stays Public')).toEqual([record]);
    const status = await request.get(`/api/v1/records/status?uri=${encodeURIComponent(record!.uri)}`);
    expect(await status.json()).toMatchObject({ state: 'indexed', cid: record!.cid });
    await page.goto(`/u/${carol.did}`);
    await expect(page.locator(`li[data-uri="${record!.uri}"]`)).toContainText('Stays Public');

    // A new sign-in does not bring the dropped scrobble back.
    await resumeNodePump();
    await signInAs(page, carol);
    await publish(page, 'After Return', 'indexed');
    expect((await records('Stays Public', 'Never Sent', 'After Return')).map((r) => r.value.track).sort()).toEqual([
      'After Return',
      'Stays Public',
    ]);
  });

  test('export_download: the owner downloads valid JSON of their own public records, without any secret', async ({
    page,
    context,
    request,
  }) => {
    const alice = account(readNetwork(), 'listener-alice');
    await signInAs(page, alice);
    const inPds = await pdsListRecords(alice, `${readNetwork().prefix}.scrobble`);
    expect(inPds.length).toBeGreaterThan(0);
    await expect.poll(() => indexedCount(request, alice), { timeout: 60_000 }).toBe(inPds.length);
    await page.goto('/settings/credentials');
    await page.getByLabel('Label', { exact: true }).first().fill('export phone');
    await page.getByRole('button', { name: 'Create app password' }).click();
    const password = await page.getByRole('textbox', { name: 'App password' }).inputValue();
    const session = (await page.evaluate(async () => (await fetch('/api/v1/auth/session')).json())) as {
      csrfToken: string;
    };
    const cookie = (await context.cookies()).find((item) => item.name === '__Host-atmusic_session');
    expect(cookie).toBeDefined();

    await page.goto('/settings');
    const downloaded = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download your data (music-export.json)' }).click();
    const download = await downloaded;
    expect(download.suggestedFilename()).toBe('music-export.json');
    const text = readFileSync(await download.path(), 'utf8');
    const exported = JSON.parse(text) as { did: string; scrobbles: Array<{ uri: string; did: string }> };
    expect(Object.keys(exported).sort()).toEqual([
      'did',
      'exportedAt',
      'follows',
      'indexing',
      'schemaVersion',
      'scrobbles',
    ]);
    expect(exported.did).toBe(alice.did);
    expect(exported.scrobbles.map((s) => s.uri).sort()).toEqual(inPds.map((record) => record.uri).sort());
    expect(new Set(exported.scrobbles.map((s) => s.did))).toEqual(new Set([alice.did]));
    for (const secret of [
      password,
      password.replaceAll(/[\s-]/g, ''),
      session.csrfToken,
      cookie!.value,
      'export phone',
    ])
      expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
    expect(text).not.toMatch(/password|secret|token|csrf|cookie|credential|dpop|refresh/i);
  });

  test('delete_owner: only the owner can delete a record, and another account’s forced attempt is refused and explained', async ({
    page,
    browser,
    request,
  }) => {
    const net = readNetwork();
    const [alice, bob] = [account(net, 'listener-alice'), account(net, 'listener-bob')];
    const uri = `at://${alice.did}/${net.prefix}.scrobble/r01`;
    const row = (tab: Page) => tab.locator(`li[data-uri="${uri}"]`);
    const record = async () =>
      (await pdsListRecords(alice, `${net.prefix}.scrobble`)).find((candidate) => candidate.uri === uri);
    const before = await record();
    expect(before).toBeDefined();
    await signInAs(page, alice);
    await expect.poll(() => indexedCount(request, alice), { timeout: 60_000 }).toBeGreaterThan(0);
    await page.goto(`/u/${alice.did}`);
    await expect(row(page).getByRole('button', { name: /^Delete/ })).toBeVisible();

    const second = await browser.newContext();
    const bobs = await second.newPage();
    await signInAs(bobs, bob);
    await bobs.goto(`/u/${alice.did}`);
    await expect(row(bobs)).toBeVisible();
    await expect(bobs.getByRole('button', { name: /^Delete/ })).toHaveCount(0);

    // Bob's feed is made to believe that the record is his, so his click sends the real request.
    await bobs.route('**/api/v1/feed?*', async (route) => {
      const url = new URL(route.request().url());
      url.searchParams.set('limit', '100');
      const response = await route.fetch({ url: url.href });
      const body = (await response.json()) as { items: Array<Record<string, unknown>> };
      const items = body.items.filter((item) => item.uri === uri).map((item) => ({ ...item, did: bob.did }));
      expect(items).toHaveLength(1);
      await route.fulfill({ response, json: { ...body, items, nextCursor: null } });
    });
    await bobs.goto('/feed');
    await row(bobs)
      .getByRole('button', { name: /^Delete/ })
      .click();
    const refused = bobs.waitForResponse((response) => response.request().method() === 'DELETE');
    await row(bobs).getByRole('button', { name: 'Confirm delete' }).click();
    const answer = await refused;
    expect(new URL(answer.url()).pathname).toBe(`/api/v1/scrobbles/${encodeURIComponent(uri)}`);
    expect(answer.status()).toBe(404);
    expect(await answer.json()).toMatchObject({ error: { code: 'not_found' } });
    await expect(row(bobs).getByRole('alert')).toBeVisible();
    await expect(row(bobs).getByRole('button', { name: /^Delete/ })).toBeEnabled();
    await second.close();

    expect(await record()).toEqual(before);
    const status = await request.get(`/api/v1/records/status?uri=${encodeURIComponent(uri)}`);
    expect(await status.json()).toMatchObject({ state: 'indexed', cid: before!.cid });
  });
});
