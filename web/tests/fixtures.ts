import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type APIRequestContext, test as base, expect, type Page } from '@playwright/test';
import { authorizeOnFixtureAs, type E2eAccount, portsFromEnv } from '../../scripts/e2e/dev-env';
import { CONTROL_TOKEN_FILE } from '../../scripts/e2e/start-stack';

function apiContextOptions() {
  return {
    // API probes need no browser cookie and can use the app's loopback listener
    // directly. Browser journeys still use the HTTPS fixture origin + proxy.
    baseURL: `http://127.0.0.1:${portsFromEnv().worker}`,
  };
}

export async function createApiContext(
  playwright: import('@playwright/test').Playwright,
  extraHTTPHeaders?: Record<string, string>,
): Promise<APIRequestContext> {
  const request = await playwright.request.newContext({ ...apiContextOptions(), extraHTTPHeaders });
  return request;
}

async function controlNode(path: string): Promise<Response> {
  const token = readFileSync(CONTROL_TOKEN_FILE, 'utf8');
  return fetch(`http://127.0.0.1:${portsFromEnv().control}${path}`, {
    method: 'POST',
    headers: { 'x-atmusic-e2e-control-token': token },
  });
}

export async function pauseNodePump(): Promise<void> {
  const response = await controlNode('/pump/pause');
  if (response.status !== 204) throw new Error(`Could not pause Node e2e pump (${response.status})`);
}

export async function resumeNodePump(): Promise<void> {
  const response = await controlNode('/pump/resume');
  if (response.status !== 204) throw new Error(`Could not resume Node e2e pump (${response.status})`);
}

/** The PDS permanently refuses this account's next call of `nsid`. */
export async function refusePdsWrite(did: string, nsid: string): Promise<void> {
  const response = await controlNode(`/pds/refuse?${new URLSearchParams({ did, nsid })}`);
  if (response.status !== 204) throw new Error(`Could not refuse the PDS write (${response.status})`);
}

export async function restartNode(signal: 'SIGKILL' | 'SIGTERM' = 'SIGKILL'): Promise<{
  generation: number;
  pid: number;
  previousPid: number;
}> {
  const response = await controlNode(`/restart?signal=${encodeURIComponent(signal)}`);
  if (!response.ok) throw new Error(`Node e2e restart failed (${response.status}): ${await response.text()}`);
  const result = (await response.json()) as { generation?: unknown; pid?: unknown; previousPid?: unknown };
  if (
    typeof result.generation !== 'number' ||
    typeof result.pid !== 'number' ||
    typeof result.previousPid !== 'number' ||
    result.pid === result.previousPid
  )
    throw new Error('Node e2e restart did not report a new process');
  return result as { generation: number; pid: number; previousPid: number };
}

/** Signs in and waits for the feed. */
export async function signIn(page: Page, who: E2eAccount): Promise<void> {
  await page.goto('/signin');
  await page.getByLabel('Your handle').fill(who.handle);
  await page.getByLabel('Your handle').press('Enter');
  await authorizeOnFixtureAs(page, who);
  await expect(page.locator('.session-identity .handle')).toHaveText(`@${who.handle}`);
}

/** An address of the test's own. The server limits sign-ins and anonymous reads per address. */
function visitorHeaders(testId: string): Record<string, string> {
  const [a, b, c] = createHash('sha256').update(testId).digest();
  return { 'x-real-ip': `10.${a}.${b}.${c}` };
}

export const test = base.extend<{ request: APIRequestContext }>({
  extraHTTPHeaders: async ({ extraHTTPHeaders }, use, { testId }) =>
    use({ ...extraHTTPHeaders, ...visitorHeaders(testId) }),
  request: async ({ playwright }, use, { testId }) => {
    const request = await createApiContext(playwright, visitorHeaders(testId));
    await use(request);
    await request.dispose();
  },
});

export { expect };
