import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  createClient,
  createServerClient,
  cookieStorage,
  serializeCookie,
  type SessionStorage,
  type StopalavaClient,
} from '../../packages/client/src/index.js';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

let s: Server;
let url: string;
let anonKey: string;
let serviceKey: string;

type Note = { id: number; user_id: string; title: string; tags: string[]; pinned: boolean };

before(async () => {
  s = await freshServer('stopalava_test_client');
  await s.ctx.db.query(`
    CREATE TABLE public.notes (
      id serial PRIMARY KEY,
      user_id uuid NOT NULL DEFAULT auth.uid(),
      title text NOT NULL,
      tags text[] NOT NULL DEFAULT '{}',
      pinned boolean NOT NULL DEFAULT false
    );
    ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY own ON public.notes FOR ALL TO authenticated
      USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
    GRANT ALL ON public.notes TO authenticated;
    GRANT USAGE ON SEQUENCE public.notes_id_seq TO authenticated;
    SELECT realtime.enable('public.notes');
    CREATE FUNCTION public.note_count() RETURNS bigint LANGUAGE sql STABLE AS 'SELECT count(*) FROM public.notes';
  `);
  await s.ctx.schema.load();
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  anonKey = await s.ctx.jwt.anonKey;
  serviceKey = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

class MemoryStorage implements SessionStorage {
  data = new Map<string, string>();
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, v);
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
}

async function signedIn(email: string, storage?: SessionStorage): Promise<StopalavaClient> {
  const c = createClient(url, anonKey, { storage });
  const { error } = await c.auth.signUp({ email, password: 'client test passphrase' });
  assert.equal(error, null);
  return c;
}

test('auth: sign up, events, persistence, refresh, sign out', async () => {
  const storage = new MemoryStorage();
  const c = createClient(url, anonKey, { storage });
  const events: string[] = [];
  c.auth.onAuthStateChange((e) => events.push(e));

  const bad = await c.auth.signInWithPassword({ email: 'nobody@example.com', password: 'whatever whatever' });
  assert.equal(bad.error?.code, 'invalid_credentials');
  assert.equal(bad.error?.status, 400);
  assert.ok(bad.error?.requestId);

  const up = await c.auth.signUp({
    email: 'kim@example.com',
    password: 'client test passphrase',
    data: { name: 'Kim' },
  });
  assert.equal(up.data?.user.email, 'kim@example.com');
  assert.ok(storage.data.get('stopalava.session'));

  // A new client restores the session from storage.
  const restored = createClient(url, anonKey, { storage });
  const user = await restored.auth.getUser();
  assert.equal(user.data?.user_metadata.name, 'Kim');

  const refreshed = await c.auth.refreshSession();
  assert.ok(refreshed.data?.access_token);
  const upd = await c.auth.updateUser({ data: { plan: 'pro' } });
  assert.equal(upd.data?.user_metadata.plan, 'pro');

  await c.auth.signOut();
  assert.equal(await c.auth.getSession(), null);
  assert.equal(storage.data.size, 0);
  assert.deepEqual(events, ['SIGNED_IN', 'TOKEN_REFRESHED', 'USER_UPDATED', 'SIGNED_OUT']);
});

test('query builder: insert, filters, order, range, count, single, update, upsert, delete, rpc', async () => {
  const c = await signedIn('lee@example.com');
  const notes = c.from<Note>('notes');

  const ins = await c
    .from<Note>('notes')
    .insert([
      { title: 'alpha', tags: ['work'] },
      { title: 'beta, with comma', tags: ['home', 'urgent'], pinned: true },
      { title: 'gamma', tags: [] },
    ])
    .select('id,title');
  assert.equal(ins.error, null);
  assert.equal(ins.data?.length, 3);
  assert.equal(ins.status, 201);

  const pinned = await notes.select('title').eq('pinned', true);
  assert.deepEqual(pinned.data, [{ title: 'beta, with comma' }]);

  const list = await c
    .from<Note>('notes')
    .select('title', { count: 'exact' })
    .order('id', { ascending: false })
    .range(0, 1);
  assert.deepEqual(
    list.data?.map((n) => n.title),
    ['gamma', 'beta, with comma'],
  );
  assert.equal(list.count, 3);

  const inList = await c.from<Note>('notes').select('title').in('title', ['alpha', 'beta, with comma']).order('id');
  assert.equal(inList.data?.length, 2, JSON.stringify(inList.error));

  const tagged = await c.from<Note>('notes').select('title').contains('tags', ['urgent']);
  assert.deepEqual(tagged.data, [{ title: 'beta, with comma' }]);

  const orq = await c.from<Note>('notes').select('title').or('title.eq.alpha,title.eq.gamma').order('title');
  assert.deepEqual(
    orq.data?.map((n) => n.title),
    ['alpha', 'gamma'],
  );

  const like = await c.from<Note>('notes').select('title').ilike('title', 'GAM%').single();
  assert.equal(like.data?.title, 'gamma');

  const none = await c.from<Note>('notes').select('*').eq('title', 'missing').maybeSingle();
  assert.equal(none.data, null);
  assert.equal(none.error, null);
  const notOne = await c.from<Note>('notes').select('*').single();
  assert.equal(notOne.error?.code, 'not_single');

  const upd = await c.from<Note>('notes').update({ pinned: true }).eq('title', 'alpha').select();
  assert.equal(upd.data?.[0].pinned, true);

  const id = ins.data![0].id;
  const up = await c.from<Note>('notes').upsert({ id, title: 'alpha v2' }).select('title');
  assert.deepEqual(up.data, [{ title: 'alpha v2' }]);

  const del = await c.from<Note>('notes').delete().eq('title', 'gamma');
  assert.equal(del.error, null);
  assert.equal(del.status, 204);

  const count = await c.rpc<number>('note_count');
  assert.equal(count.data, 2);

  // Another user sees none of it (RLS).
  const other = await signedIn('max@example.com');
  const theirs = await other.from('notes').select('*');
  assert.deepEqual(theirs.data, []);

  const badCol = await c.from('notes').select('*').eq('nope', 1);
  assert.equal(badCol.error?.code, 'unknown_column');
});

test('storage: upload, download, list, signed URL, public URL, remove', async () => {
  const admin = createClient(url, serviceKey);
  assert.equal((await admin.storage.createBucket('files')).error, null);
  assert.equal((await admin.storage.createBucket('public-assets', { public: true })).error, null);

  const c = await signedIn('nia@example.com');
  const files = c.storage.from('files');
  const up = await files.upload('nia/hello world.txt', 'hello from the client', { contentType: 'text/plain' });
  assert.equal(up.error, null, JSON.stringify(up.error));

  const dl = await files.download('nia/hello world.txt');
  assert.equal(await dl.data?.text(), 'hello from the client');

  const dup = await files.upload('nia/hello world.txt', 'again', { contentType: 'text/plain' });
  assert.equal(dup.error?.status, 409);
  const over = await files.upload('nia/hello world.txt', 'v2', { contentType: 'text/plain', upsert: true });
  assert.equal(over.error, null);

  const listed = await files.list('nia/');
  assert.deepEqual(
    listed.data?.map((o) => o.name),
    ['nia/hello world.txt'],
  );

  const signed = await files.createSignedUrl('nia/hello world.txt', 60);
  assert.equal(await (await fetch(signed.data!.signedUrl)).text(), 'v2');

  await c.storage
    .from('public-assets')
    .upload('logo.png', new Uint8Array([137, 80, 78, 71]), { contentType: 'image/png' });
  const pub = await fetch(c.storage.from('public-assets').getPublicUrl('logo.png'));
  assert.equal(pub.status, 200);
  assert.equal(pub.headers.get('content-type'), 'image/png');

  assert.equal((await files.remove('nia/hello world.txt')).error, null);
  assert.equal((await files.download('nia/hello world.txt')).error?.status, 404);
});

test('realtime: receives own changes only, and unsubscribes cleanly', async () => {
  const c = await signedIn('ola@example.com');
  const other = await signedIn('pat@example.com');
  const received: string[] = [];
  let resolveFirst!: () => void;
  const first = new Promise<void>((r) => (resolveFirst = r));

  const statuses: string[] = [];
  c.realtime.onStatusChange((st) => statuses.push(st));
  const unsubscribe = c.realtime.subscribe<Note>({ table: 'notes', event: 'INSERT' }, (e) => {
    received.push(e.record!.title);
    resolveFirst();
  });
  await waitFor(() => c.realtime.status === 'open');
  await new Promise((r) => setTimeout(r, 100)); // let the subscribe message land

  await other.from('notes').insert({ title: 'not yours' });
  await c.from('notes').insert({ title: 'mine' });
  await first;
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(received, ['mine']);

  unsubscribe();
  assert.equal(c.realtime.status, 'closed');
  assert.deepEqual(statuses, ['connecting', 'open', 'closed']);
});

test('network failures surface as errors, not exceptions', async () => {
  const c = createClient('http://127.0.0.1:1', anonKey);
  const r = await c.from('notes').select('*');
  assert.equal(r.error?.code, 'network_error');
  assert.equal(r.error?.status, 0);
});

async function waitFor(cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('client: magic-link code sign-in, password reset email, sessions', async () => {
  const c = createClient(url, anonKey);
  assert.equal((await c.auth.signInWithOtp({ email: 'otp.client@example.com' })).error, null);
  const mail = [...s.ctx.auth.mailer.outbox].reverse().find((m) => m.to === 'otp.client@example.com')!;
  const code = /code: (\d{6})/.exec(mail.text)![1];
  const v = await c.auth.verifyOtp({ email: 'otp.client@example.com', token: code, type: 'email' });
  assert.equal(v.error, null);
  assert.equal((await c.auth.getUser()).data?.email, 'otp.client@example.com');
  const sessions = await c.auth.listSessions();
  assert.equal(sessions.data?.filter((x) => x.current).length, 1);
  assert.equal((await c.auth.resetPasswordForEmail('nobody-here@example.com')).error, null);
});

test('client: MFA enroll and verify upgrades the session to aal2', async () => {
  const { base32Decode, currentStep, totp } = await import('../../src/auth/mfa.js');
  const c = await signedIn('mfa.client@example.com');
  const enrolled = await c.auth.mfa.enroll({ friendlyName: 'phone' });
  assert.equal(enrolled.error, null);
  const code = totp(base32Decode(enrolled.data!.totp.secret), currentStep());
  const verified = await c.auth.mfa.challengeAndVerify({ factorId: enrolled.data!.id, code });
  assert.equal(verified.error, null, JSON.stringify(verified.error));
  assert.equal((await c.auth.mfa.getAuthenticatorAssuranceLevel()).data?.current_level, 'aal2');
});

test('client: broadcast and presence channels', async () => {
  const a = await signedIn('chan.a@example.com');
  const b = await signedIn('chan.b@example.com');
  const got: unknown[] = [];
  const presence: string[][] = [];
  const chA = a.channel('game:1', { presence: { key: 'player-a' } });
  chA.on('presence', { event: 'sync' }, () => presence.push(Object.keys(chA.presenceState()).sort()));
  const subscribedA = new Promise((r) => chA.subscribe((st) => st === 'SUBSCRIBED' && r(null)));
  await subscribedA;
  await chA.track({ hp: 100 });

  const chB = b.channel('game:1', { presence: { key: 'player-b' }, broadcast: { ack: true } });
  chB.on('broadcast', { event: 'move' }, (m) => got.push(m.payload));
  await new Promise((r) => chB.subscribe((st) => st === 'SUBSCRIBED' && r(null)));
  await chB.track({ hp: 90 });
  await waitFor(() => presence.some((p) => p.join() === 'player-a,player-b'));
  assert.deepEqual(
    chB.presenceState()['player-a'].map((m) => m.hp),
    [100],
  );

  assert.equal(await chA.send({ type: 'broadcast', event: 'move', payload: { x: 3 } }), 'ok');
  await waitFor(() => got.length === 1);
  assert.deepEqual(got, [{ x: 3 }]);

  await chB.unsubscribe();
  await waitFor(() => presence.at(-1)?.join() === 'player-a');
  await chA.unsubscribe();
  assert.equal(a.realtime.status, 'closed');
});

test('client: storage move, copy, info and signed uploads', async () => {
  const admin = createClient(url, serviceKey);
  await admin.storage.createBucket('client-files');
  const c = await signedIn('files.client@example.com');
  const files = c.storage.from('client-files');
  await files.upload('a.txt', 'alpha', { contentType: 'text/plain' });
  assert.equal((await files.move('a.txt', 'b.txt')).error, null);
  assert.equal((await files.copy('b.txt', 'c.txt')).error, null);
  assert.equal((await files.info('c.txt')).data?.size, 5);
  const signed = await files.createSignedUploadUrl('direct.txt');
  assert.equal(signed.error, null);
  const anonClient = createClient(url, anonKey);
  const up = await anonClient.storage
    .from('client-files')
    .uploadToSignedUrl('direct.txt', signed.data!.token, 'direct!', {
      contentType: 'text/plain',
    });
  assert.equal(up.error, null, JSON.stringify(up.error));
  assert.equal(await (await files.download('direct.txt')).data?.text(), 'direct!');
});

test('client: typed with a generated Database type (compile-time check)', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const types = await (await fetch(`${url}/rest/v1/_types`, { headers: { apikey: serviceKey } })).text();
  const dir = mkdtempSync(path.join(tmpdir(), 'stopalava-client-types-'));
  writeFileSync(path.join(dir, 'database.types.ts'), types);
  const clientEntry = path.resolve('packages/client/src/index.ts');
  writeFileSync(
    path.join(dir, 'app.ts'),
    `import { createClient } from ${JSON.stringify(clientEntry.replace(/\.ts$/, '.js'))};
import type { Database } from './database.types';
const db = createClient<Database>('http://x', 'k');
async function main() {
  const { data } = await db.from('notes').select('id,title').eq('pinned', true);
  const title: string | undefined = data?.[0].title;
  const n: number | null = (await db.rpc('note_count')).data;
  // @ts-expect-error unknown column
  db.from('notes').select('*').eq('nope', 1);
  // @ts-expect-error unknown table
  db.from('nope_table');
  return [title, n];
}
export { main };
`,
  );
  try {
    execFileSync(
      path.resolve('node_modules/.bin/tsc'),
      [
        '--noEmit',
        '--strict',
        '--skipLibCheck',
        '--target',
        'es2022',
        '--module',
        'nodenext',
        '--moduleResolution',
        'nodenext',
        '--lib',
        'es2022,dom',
        path.join(dir, 'app.ts'),
      ],
      { stdio: 'pipe' },
    );
  } catch (e) {
    assert.fail(`typed client failed to compile:\n${(e as { stdout: Buffer }).stdout.toString()}`);
  }
});

test('client: phone sign-in with an SMS code, and passkeys through a pluggable provider', async () => {
  const { createCredential, getAssertion } = await import('./webauthn.js');
  s.ctx.cfg.auth.sms.provider = 'memory';
  s.ctx.cfg.auth.sms.rateLimitSec = 0;
  try {
    // A stand-in for navigator.credentials (as a React Native passkey module would be).
    let cred: ReturnType<typeof createCredential>['credential'] | undefined;
    const origin = 'http://localhost:3000';
    const db = createClient(url, anonKey, {
      webauthn: {
        async create(options) {
          const c = createCredential(options, { origin });
          cred = c.credential;
          return c.response;
        },
        async get(options) {
          return getAssertion(cred!, options, { origin });
        },
      },
    });

    const sent = await db.auth.signInWithOtp({ phone: '+1 415 555 0142' });
    assert.equal(sent.error, null);
    const code = /(\d{6})/.exec(s.ctx.auth.sms.outbox.at(-1)!.body)![1];
    const v = await db.auth.verifyOtp({ phone: '+14155550142', token: code, type: 'sms' });
    assert.equal(v.error, null);
    assert.equal(v.data!.user.phone, '+14155550142');

    const reg = await db.auth.passkeys.register({ friendlyName: 'Test key' });
    assert.equal(reg.error, null, reg.error?.message);
    assert.equal(reg.data!.friendly_name, 'Test key');
    assert.equal((await db.auth.passkeys.list()).data!.length, 1);

    await db.auth.signOut();
    const signedIn = await db.auth.signInWithPasskey();
    assert.equal(signedIn.error, null, signedIn.error?.message);
    assert.equal((await db.auth.getSession())?.user.phone, '+14155550142');

    // A cancelled prompt is reported as an error, not thrown.
    const cancelled = createClient(url, anonKey, {
      webauthn: {
        create: async () => {
          throw Object.assign(new Error('The operation was cancelled'), { name: 'NotAllowedError' });
        },
        get: async () => {
          throw Object.assign(new Error('The operation was cancelled'), { name: 'NotAllowedError' });
        },
      },
    });
    const r = await cancelled.auth.signInWithPasskey();
    assert.equal(r.error?.code, 'passkey_cancelled');
  } finally {
    s.ctx.cfg.auth.sms.provider = 'none';
  }
});

test('server-side rendering: the session lives in cookies, shared between requests', async () => {
  // A cookie jar standing in for the browser: each "request" reads it, each "response" writes it.
  const jar = new Map<string, string>();
  const request = () => ({
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    setAll: (list: { name: string; value: string; options: { maxAge?: number } }[]) => {
      for (const c of list) {
        if (c.options.maxAge === 0) jar.delete(c.name);
        else jar.set(c.name, c.value);
      }
    },
  });
  const first = createServerClient(url, anonKey, { cookies: request(), autoRefreshToken: false });
  const up = await first.auth.signUp({ email: 'ssr@example.com', password: 'client test passphrase' });
  assert.equal(up.error, null);
  assert.ok(
    [...jar.keys()].some((k) => k.startsWith('stopalava-session')),
    'the session is in a cookie',
  );
  assert.ok(
    [...jar.values()].every((v) => /^[A-Za-z0-9_.-]+$/.test(v)),
    'cookie-safe values',
  );

  // The next request (a new client, as on a server) sees the same user.
  const next = createServerClient(url, anonKey, { cookies: request(), autoRefreshToken: false });
  const me = await next.auth.getUser();
  assert.equal(me.data?.email, 'ssr@example.com');
  assert.equal((await next.auth.signOut()).error, null);
  assert.equal(jar.size, 0, 'sign-out clears the cookies');

  // Large values are split into chunks and read back whole.
  const big = 'x'.repeat(9000);
  const store = cookieStorage(request());
  await store.setItem('k', big);
  assert.ok(jar.has('k.0') && jar.has('k.2') && !jar.has('k'));
  assert.equal(await store.getItem('k'), big);
  await store.setItem('k', 'small');
  assert.deepEqual([...jar.keys()], ['k'], 'old chunks are removed');
  assert.equal(
    serializeCookie('a', 'b', { maxAge: 0, sameSite: 'lax', httpOnly: true }),
    'a=b; Path=/; Max-Age=0; SameSite=Lax; HttpOnly',
  );
});
