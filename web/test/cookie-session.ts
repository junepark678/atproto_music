import { SESSION_DID_HEADER } from '@atmusic/core/api-types';
import { onTestFinished, vi } from 'vitest';
import { type Session, sessionClient } from '../src/session/client';
import { listenForSessionReady } from '../src/session/reauth-channel';
import { type AppState, setSession } from '../src/state/store';

let cookie: Session | null = null;

/** `response` as the server sends it to a request made with `did`'s session cookie. */
export function answerFor(did: string, response: Response): Response {
  if (response.status !== 401) response.headers.set(SESSION_DID_HEADER, did);
  return response;
}

/** Stubs `fetch` with a server that knows the cookie `signIn` set and names its account in every answer. */
export function stubServer(
  answer: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>,
): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const sender = cookie;
    if (String(input) === '/api/v1/auth/session')
      return sender === null ? new Response(null, { status: 401 }) : Response.json(sender);
    const response = await answer(input, init);
    return sender === null ? response : answerFor(sender.did, response);
  });
}

/** Checks the session when the user returns, as main.tsx has it do, until the test ends. */
export function watchReturns(): void {
  onTestFinished(listenForSessionReady(sessionClient()));
}

/** Gives the stubbed server and the browser `session`, and publishes it to `state`. */
export async function signIn(session: Session | null, state?: AppState): Promise<void> {
  cookie = session;
  await sessionClient().refresh();
  if (state) setSession(state, session, null, { reauthRequired: session?.status === 'reauth_required' });
}
