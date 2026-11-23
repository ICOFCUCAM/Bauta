/**
 * A real Stopalava server for client-library tests (Python, Dart, Swift,
 * Kotlin). Starts on a fresh database, creates a few test tables, and prints
 * one JSON line: {url, anon_key, service_key, outbox}. `outbox` is a tiny side
 * server exposing sent emails and SMS so tests can read sign-in codes.
 * Stops when stdin closes.
 *
 *   npx tsx clients/test-server.ts [database-name]
 */
import { createServer } from 'node:http';
import { freshServer } from '../test/integration/helpers.js';

const name = process.argv[2] ?? 'stopalava_test_clients';
const s = await freshServer(name, {
  AUTH_ANONYMOUS_ENABLED: 'true',
  AUTH_EMAIL_RATE_LIMIT: '0',
  SMS_PROVIDER: 'memory',
  AUTH_SMS_RATE_LIMIT: '0',
  AUTH_SMS_MAX_PER_IP_HOUR: '100000',
  AUTH_SMS_MAX_PER_HOUR: '100000',
  SENTINEL_RATE_LIMIT_PER_MIN: '100000',
  SENTINEL_BRUTE_FORCE_THRESHOLD: '1000',
  FUNCTIONS_DIR: `/tmp/stopalava-${name}-functions`,
});
await s.ctx.db.query(`
  CREATE TABLE public.todos (
    id serial PRIMARY KEY,
    user_id uuid NOT NULL DEFAULT auth.uid(),
    title text NOT NULL,
    done boolean NOT NULL DEFAULT false,
    priority int NOT NULL DEFAULT 0,
    tags text[] NOT NULL DEFAULT '{}'
  );
  ALTER TABLE public.todos ENABLE ROW LEVEL SECURITY;
  CREATE POLICY own ON public.todos FOR ALL TO authenticated
    USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
  GRANT ALL ON public.todos TO authenticated;
  GRANT USAGE ON SEQUENCE public.todos_id_seq TO authenticated;
  SELECT realtime.enable('public.todos');
  CREATE FUNCTION public.add(a int, b int) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT a + b';
  GRANT EXECUTE ON FUNCTION public.add(int, int) TO anon, authenticated;
`);
await s.ctx.schema.load();
await s.app.listen({ port: 0, host: '127.0.0.1' });
const url = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
s.ctx.cfg.auth.externalUrl = url;

if (s.functions.available) {
  await fetch(`${url}/admin/v1/functions/echo`, {
    method: 'PUT',
    headers: { apikey: await s.ctx.jwt.serviceKey, 'content-type': 'application/json' },
    body: JSON.stringify({
      verify_jwt: false,
      source: `Deno.serve(async (req) => Response.json({ method: req.method, body: req.method === 'GET' ? null : await req.json().catch(() => null), auth: req.headers.get('authorization') !== null }));`,
    }),
  });
}

const outbox = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/sms') return res.end(JSON.stringify(s.ctx.auth.sms.outbox));
  if (req.url === '/mail') return res.end(JSON.stringify(s.ctx.auth.mailer.outbox));
  res.statusCode = 404;
  res.end('{}');
});
await new Promise<void>((r) => outbox.listen(0, '127.0.0.1', () => r()));

process.stdout.write(
  JSON.stringify({
    url,
    anon_key: await s.ctx.jwt.anonKey,
    service_key: await s.ctx.jwt.serviceKey,
    outbox: `http://127.0.0.1:${(outbox.address() as { port: number }).port}`,
    functions: s.functions.available,
  }) + '\n',
);

const stop = async () => {
  outbox.close();
  await s.close();
  process.exit(0);
};
process.stdin.on('end', () => void stop());
process.stdin.on('close', () => void stop());
process.stdin.resume();
process.on('SIGTERM', () => void stop());
