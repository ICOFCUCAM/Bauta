import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AuthHooks } from '../../src/auth/hooks.js';
import { guardedFetch } from '../../src/storage/outbound.js';

// HTTPS auth hooks go through the same address guard as webhooks (M1.4).
const hooksWith = (fetcher: typeof fetch) =>
  new AuthHooks({} as never, { hooks: { secret: 'v1,whsec_dGVzdA==' } } as never, fetcher) as unknown as {
    callHttp(url: string, name: string, event: Record<string, unknown>): Promise<unknown>;
  };

test('an auth hook at a private or internal address is refused', async () => {
  const hooks = hooksWith(guardedFetch(false, true));
  for (const url of ['http://127.0.0.1:9/hook', 'http://169.254.169.254/latest/meta-data', 'http://10.0.0.1/x'])
    await assert.rejects(hooks.callHttp(url, 'send_email', {}), /could not be reached/, url);
});

test('a hook that redirects is refused, not followed', async () => {
  const srv = createServer((_req, res) => {
    res.writeHead(307, { location: 'http://169.254.169.254/' });
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  try {
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/hook`;
    await assert.rejects(hooksWith(guardedFetch(true, false)).callHttp(url, 'send_email', {}), /HTTP 307/);
  } finally {
    srv.close();
  }
});
