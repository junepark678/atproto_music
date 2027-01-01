import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { closeWorlds, type Signed, startWorld, type World } from '../journey/world';
import { TEST_PUBLIC_ORIGIN } from '../support/app';

afterEach(async () => closeWorlds());

function jsonBody(size: number): string {
  const prefix = '{"artist":"A","track":"T","listenedAt":"2026-01-15T11:00:00Z","padding":"';
  const suffix = '"}';
  const body = `${prefix}${'x'.repeat(size - Buffer.byteLength(prefix) - Buffer.byteLength(suffix))}${suffix}`;
  if (Buffer.byteLength(body) !== size) throw new Error(`expected ${size} bytes, got ${Buffer.byteLength(body)}`);
  return body;
}

async function post(world: World, body: string, framing: 'length' | 'chunked', session: Signed) {
  const address = world.listenerAddress;
  return new Promise<{
    status: number;
    body: string;
    sentContentLength: string | number | string[] | undefined;
    sentTransferEncoding: string | number | string[] | undefined;
  }>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: address.port,
        method: 'POST',
        path: '/api/v1/scrobbles',
        headers: {
          host: address.authority,
          origin: TEST_PUBLIC_ORIGIN,
          cookie: `__Host-atmusic_session=${session.token}`,
          'x-csrf-token': session.csrf,
          'idempotency-key': `body-boundary-${framing}-${Buffer.byteLength(body)}`,
          'content-type': 'application/json',
          ...(framing === 'length' ? { 'content-length': String(Buffer.byteLength(body)) } : {}),
          ...(framing === 'chunked' ? { 'transfer-encoding': 'chunked' } : {}),
          connection: 'close',
        },
      },
      (res) => {
        let response = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (response += chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: response,
            sentContentLength: req.getHeader('content-length'),
            sentTransferEncoding: req.getHeader('transfer-encoding'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('Node JSON mutation body boundary', () => {
  it('accepts exactly 65536 bytes through the JSON parser and rejects 65537 before any mutation, with Content-Length and chunked framing', async () => {
    const { w, alice } = await startWorld();
    const session = await w.signIn(alice);
    const baseline = w.count('scrobbles', 'did = ?', alice.did);
    const operations = w.count('operations', 'did = ?', alice.did);

    for (const framing of ['length', 'chunked'] as const) {
      const boundary = await post(w, jsonBody(65_536), framing, session);
      expect(boundary.status, `${framing} boundary should reach JSON validation: ${boundary.body}`).toBe(422);
      expect(boundary.body).toContain('"padding":"unknown field"');
      expect(boundary.sentContentLength === undefined).toBe(framing === 'chunked');
      expect(boundary.sentTransferEncoding).toBe(framing === 'chunked' ? 'chunked' : undefined);
      const oversized = await post(w, jsonBody(65_537), framing, session);
      expect(oversized.status, `${framing} oversized body`).toBe(413);
      expect(oversized.body).toContain('payload_too_large');
      expect(w.count('scrobbles', 'did = ?', alice.did)).toBe(baseline);
      expect(w.count('operations', 'did = ?', alice.did)).toBe(operations);
    }
  });
});
