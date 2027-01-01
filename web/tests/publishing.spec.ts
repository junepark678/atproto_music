// Writes that do not go straight through, on the real Node stack: a lost
// response, a write the PDS refuses for good, and a follow that is held before
// it is confirmed (#114 submit_retry and poll_terminal, #118 follow_state and
// unfollow_failure). Each step asserts the page, the API and the PDS.
//
// The writer is listener-single (scripts/e2e/dev-env.ts). Its scrobbles name no
// album, which web/tests/listening.spec.ts relies on.

import type { Page } from '@playwright/test';
import {
  account,
  authorizeOnFixtureAs,
  type E2eAccount,
  type E2eNetwork,
  pdsListRecords,
  readNetwork,
} from '../../scripts/e2e/dev-env';
import { toLocalInput } from '../src/components/format';
import { expect, pauseNodePump, refusePdsWrite, resumeNodePump, test } from './fixtures';

let net: E2eNetwork;
let writer: E2eAccount;
let friend: E2eAccount;

test.beforeAll(() => {
  net = readNetwork();
  writer = account(net, 'listener-single');
  friend = account(net, 'listener-bob');
});

test.afterEach(resumeNodePump);

async function signIn(page: Page): Promise<void> {
  await page.goto('/signin');
  await page.getByLabel('Your handle').fill(writer.handle);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await authorizeOnFixtureAs(page, writer);
  await expect(page.locator('.session-identity')).toContainText(`@${writer.handle}`);
}

async function fillScrobble(page: Page, track: string): Promise<void> {
  await page.goto('/scrobble');
  await page.getByLabel('Artist').fill('Massive Attack');
  await page.getByLabel('Track').fill(track);
  await page.getByLabel('Listened at').fill(toLocalInput(net.fixtureNowMs - 120_000, 'UTC').slice(0, 16));
}

const published = async (track: string) =>
  (await pdsListRecords(writer, `${net.prefix}.scrobble`)).filter((record) => record.value.track === track);

test('retrying a scrobble whose accepted response was lost repeats its key and publishes one record', async ({
  page,
}) => {
  await signIn(page);
  await fillScrobble(page, 'Unfinished Sympathy');
  const attempts: Array<{ key: string | undefined; status: number; operation: string }> = [];
  await page.route('**/api/v1/scrobbles', async (route) => {
    const response = await route.fetch();
    const { operation } = (await response.json()) as { operation: { id: string } };
    attempts.push({
      key: route.request().headers()['idempotency-key'],
      status: response.status(),
      operation: operation.id,
    });
    // The server has accepted the first request; only its answer is lost.
    if (attempts.length === 1) await route.abort('connectionreset');
    else await route.fulfill({ response });
  });
  await pauseNodePump();

  const publish = page.getByRole('button', { name: 'Publish scrobble' });
  await publish.click();
  await expect(page.locator('#form-error')).toBeVisible();
  await expect(page.locator('li[data-op-id]')).toHaveCount(0);
  await expect(page.getByLabel('Track')).toHaveValue('Unfinished Sympathy');

  await publish.click();
  const submission = page.locator('li[data-op-id]');
  await expect(submission).toHaveCount(1);
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toEqual({
    key: expect.stringMatching(/^[0-9a-f-]{36}$/),
    status: 202,
    operation: expect.any(String),
  });
  expect(attempts[1]).toEqual(attempts[0]);
  await expect(submission).toHaveAttribute('data-op-id', attempts[0]!.operation);

  // Accepted but not sent: pending, with no word of a publication.
  const status = submission.locator('.op-status');
  await expect(status).toHaveText('Scrobble queued');
  await expect(status).toHaveAttribute('data-tone', 'pending');
  expect(await published('Unfinished Sympathy')).toEqual([]);

  // On the PDS, while the index has confirmed nothing: published, not yet a success.
  const recordStatus = '**/api/v1/records/status**';
  await page.route(recordStatus, (route) => route.abort());
  await resumeNodePump();
  await expect(status).toHaveText('Scrobble published to your PDS; waiting for the index', { timeout: 60_000 });
  await expect(status).toHaveAttribute('data-tone', 'pending');
  expect(await published('Unfinished Sympathy')).toHaveLength(1);

  await page.unroute(recordStatus);
  await expect(status).toHaveText('Indexed: visible in your public history', { timeout: 60_000 });
  await expect(status).toHaveAttribute('data-tone', 'success');
  await expect(submission).toHaveCount(1);
  expect(await published('Unfinished Sympathy')).toHaveLength(1);
});

test('a scrobble the PDS refuses for good is shown as failed and never as published', async ({ page }) => {
  await signIn(page);
  await fillScrobble(page, 'Refused Track');
  await refusePdsWrite(writer.did, 'com.atproto.repo.createRecord');
  await page.getByRole('button', { name: 'Publish scrobble' }).click();
  const status = page.locator('li[data-op-id] .op-status');
  await expect(status).toHaveText(/^Scrobble failed \([a-z_]+\)$/, { timeout: 60_000 });
  await expect(status).toHaveAttribute('data-tone', 'failed');
  await expect(page.locator('li[data-op-id]')).not.toContainText(/published|indexed/i);
  expect(await published('Refused Track')).toEqual([]);
});

test('a follow waits for its confirmation, and a refused unfollow keeps it and can be retried', async ({
  page,
  request,
}) => {
  const notify = await request.post('/api/v1/notify', { data: { did: friend.did } });
  expect(notify.status()).toBe(202);
  await expect
    .poll(async () => (await request.get(`/api/v1/users/${encodeURIComponent(friend.did)}/profile`)).status(), {
      timeout: 60_000,
    })
    .toBe(200);
  const follows = async () =>
    (await pdsListRecords(writer, `${net.prefix}.follow`)).map((record) => record.value.subject);

  await signIn(page);
  await page.goto(`/u/${friend.did}`);
  const control = page.locator('.follow-control');
  const status = control.locator('.follow-status');
  const followers = page.locator('[data-count="followers"]');
  await expect(status).toHaveText('Not following');
  await expect(followers).toHaveText('0');

  await pauseNodePump();
  await control.getByRole('button', { name: 'Follow', exact: true }).click();
  await expect(status).toHaveText('Follow queued');
  await expect(control.getByRole('button')).toHaveCount(0);
  await expect(followers).toHaveText('0');
  expect(await follows()).toEqual([]);

  await resumeNodePump();
  await expect(status).toHaveText('Following (confirmed)', { timeout: 60_000 });
  await expect(followers).toHaveText('1');
  expect(await follows()).toEqual([friend.did]);

  await refusePdsWrite(writer.did, 'com.atproto.repo.deleteRecord');
  await control.getByRole('button', { name: 'Unfollow' }).click();
  await expect(status).toHaveText(
    /^Unfollow failed \([a-z_]+\)\. Your follow record was not removed; you still follow this account\.$/,
    { timeout: 60_000 },
  );
  await expect(followers).toHaveText('1');
  expect(await follows()).toEqual([friend.did]);

  await control.getByRole('button', { name: 'Unfollow' }).click();
  await expect(status).toHaveText('Not following (unfollow confirmed)', { timeout: 60_000 });
  await expect(followers).toHaveText('0');
  expect(await follows()).toEqual([]);
});
