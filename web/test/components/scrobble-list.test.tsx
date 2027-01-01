import type { Scrobble } from '@atmusic/core/api-types';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, expect, it } from 'vitest';
import { writes } from '../../src/api/writes';
import { ScrobbleList } from '../../src/components/scrobble-list';
import { signIn, stubServer } from '../cookie-session';
import { example, SESSION } from '../routes/support';
import { settle as turns } from '../settle';

const settle = () => act(turns);
afterEach(() => sessionStorage.clear());

it.each([
  [429, 'rate_limited', '29', 'Too many requests. Try again in 29 seconds.'],
  [429, 'rate_limited', null, 'Too many requests. Try again shortly.'],
  [503, 'service_busy', '1', 'The server is busy. Try again in 1 second.'],
])('says beside the row why a %i %s (Retry-After: %s) refused its deletion, until the next action', async (...c) => {
  const [status, code, retryAfter, text] = c;
  stubServer(() =>
    Response.json(
      { error: { code, message: 'refused', requestId: 'r1' } },
      { status, headers: retryAfter === null ? {} : { 'retry-after': retryAfter } },
    ),
  );
  await signIn(SESSION);
  const [first, second] = example<{ items: Scrobble[] }>('scrobble-page').items;
  const items = [first!, { ...(second ?? first!), uri: `${first!.uri}-other` as Scrobble['uri'] }];
  const root = document.createElement('div');
  await act(() =>
    render(
      <ScrobbleList
        items={items.map((scrobble) => ({ scrobble }))}
        label="Scrobbles"
        canDelete={() => true}
        onDelete={async (s) => void (await writes.deleteScrobble(s.uri, undefined, SESSION.did))}
      />,
      root,
    ),
  );
  const row = root.querySelector('li')!;
  const button = (label: string) => [...row.querySelectorAll('button')].find((b) => b.textContent === label)!;
  await act(() => button('Delete').click());
  await act(() => button('Confirm delete').click());
  await settle();
  const alerts = () => [...root.querySelectorAll('[role="alert"]')];
  expect(alerts().map((alert) => alert.textContent)).toEqual([text]);
  expect(row.contains(alerts()[0]!)).toBe(true);

  await act(() => button('Delete').click());
  expect(alerts()).toEqual([]);
  await act(() => render(null, root));
});
