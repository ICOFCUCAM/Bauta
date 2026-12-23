# @bauta/client

The official JavaScript/TypeScript client for [Bauta](https://github.com/ICOFCUCAM/stopalava).

It has no dependencies, is fully typed, and runs in browsers, Node.js 20+, Deno and Bun. Calls resolve to `{ data, error }` and never throw for API errors.

Not yet on npm (`npm install @bauta/client` will work once it is published). Until then, build a package from a clone of the repository and install that:

```bash
git clone --depth 1 https://github.com/ICOFCUCAM/stopalava
npm install --prefix stopalava/packages/client --no-save typescript@5   # packing builds the client
npm pack ./stopalava/packages/client     # writes bauta-client-<version>.tgz
npm install ./bauta-client-*.tgz
```

It ships as an ES module and as CommonJS (`require('@bauta/client')`), with type declarations for both.

```ts
import { createClient } from '@bauta/client';

const bauta = createClient('https://api.example.com', ANON_KEY, {
  storage: localStorage, // keep users signed in across reloads (optional)
});
```

## Auth

```ts
const { data, error } = await bauta.auth.signUp({ email, password, data: { name: 'Ada' } });
await bauta.auth.signInWithPassword({ email, password });
await bauta.auth.updateUser({ data: { theme: 'dark' } });
await bauta.auth.signOut(); // or { scope: 'global' }

bauta.auth.onAuthStateChange((event, session) => {
  // SIGNED_IN | SIGNED_OUT | TOKEN_REFRESHED | USER_UPDATED
});
```

Access tokens are refreshed automatically before they expire. Concurrent requests share a single refresh.

Pass the generated `Database` type (`npm run gen:types`) for typed tables, columns and functions:

```ts
import type { Database } from './database.types';
const bauta = createClient<Database>(URL, ANON_KEY);
const { data } = await bauta.from('todos').select('*'); // data: Database['public']['Tables']['todos']['Row'][]
```

## More sign-in methods

```ts
// Magic link + 6-digit code
await bauta.auth.signInWithOtp({ email });
await bauta.auth.verifyOtp({ email, token: '123456', type: 'email' });

// OAuth (PKCE by default). On the callback page:
await bauta.auth.signInWithOAuth({
  provider: 'github',
  options: { redirectTo: 'https://app.example.com/callback' },
});
await bauta.auth.getSessionFromUrl(); // exchanges ?code= or reads #access_token=

// Anonymous, password reset, sessions
await bauta.auth.signInAnonymously();
await bauta.auth.resetPasswordForEmail(email, { redirectTo: 'https://app.example.com/reset' });
const { data: sessions } = await bauta.auth.listSessions();
```

## Multi-factor authentication

```ts
const { data: factor } = await bauta.auth.mfa.enroll({ friendlyName: 'Phone' });
// show factor.totp.uri as a QR code, then:
await bauta.auth.mfa.challengeAndVerify({ factorId: factor.id, code: '123456' }); // session is now aal2
const { data: aal } = await bauta.auth.mfa.getAuthenticatorAssuranceLevel();
```

## Database

```ts
type Todo = { id: number; title: string; done: boolean; tags: string[] };

const { data, error, count } = await bauta
  .from<Todo>('todos')
  .select('id,title', { count: 'exact' })
  .eq('done', false)
  .contains('tags', ['work'])
  .order('id', { ascending: false })
  .range(0, 19);

await bauta.from<Todo>('todos').insert({ title: 'Ship it' }).select();
await bauta.from<Todo>('todos').update({ done: true }).eq('id', 1);
await bauta.from<Todo>('todos').upsert({ id: 1, title: 'Renamed' });
await bauta.from<Todo>('todos').delete().in('id', [1, 2]);

const { data: todo } = await bauta.from<Todo>('todos').select('*').eq('id', 1).single();
const { data: total } = await bauta.rpc<number>('todo_count');
```

Filters: `eq neq gt gte lt lte like ilike is in contains containedBy textSearch not or`, plus `filter(column, op, value)` for anything else.

## Storage

```ts
const avatars = bauta.storage.from('avatars');
await avatars.upload(`${userId}/me.png`, file, { upsert: true });
const { data: blob } = await avatars.download(`${userId}/me.png`);
const { data: link } = await avatars.createSignedUrl(`${userId}/me.png`, 3600);
const url = bauta.storage.from('public-assets').getPublicUrl('logo.png');
await avatars.move('old.png', 'new.png');
// Resized on the fly (WebP, 200px wide); also works with download() and createSignedUrl()
const thumb = bauta.storage
  .from('public-assets')
  .getPublicUrl('hero.jpg', { transform: { width: 200, format: 'webp' } });
const { data: upload } = await avatars.createSignedUploadUrl('incoming/photo.png'); // hand to a browser
await bauta.storage.from('avatars').uploadToSignedUrl('incoming/photo.png', upload.token, file);
```

## Realtime: Broadcast and Presence

```ts
const room = bauta.channel('room:42', { private: true, presence: { key: userId } });
room
  .on('broadcast', { event: 'cursor' }, ({ payload }) => moveCursor(payload))
  .on('presence', { event: 'sync' }, () => renderOnline(room.presenceState()))
  .subscribe(async (status) => {
    if (status === 'SUBSCRIBED') await room.track({ name: 'Ada' });
  });
await room.send({ type: 'broadcast', event: 'cursor', payload: { x: 10, y: 20 } });
```

## Realtime: database changes

```ts
const unsubscribe = bauta.realtime.subscribe<Todo>(
  { table: 'todos', event: 'INSERT', filter: { done: 'eq.false' } },
  (change) => console.log(change.event, change.record),
);
```

The client connects on the first subscription, reconnects with backoff, re-subscribes, and uses a fresh token on each reconnect. Row-level security applies to every event.

## Server-side rendering

Keep the session in cookies, so the server (Next.js, SvelteKit, Remix, Astro, Express…) and the browser share one signed-in user:

```ts
import { createServerClient, createBrowserClient } from '@bauta/client';

// Server: a route handler, server component or action (Next.js shown).
const cookieStore = await cookies();
const bauta = createServerClient(URL, PUBLIC_KEY, {
  cookies: {
    getAll: () => cookieStore.getAll(),
    setAll: (list) => list.forEach(({ name, value, options }) => cookieStore.set(name, value, options)),
  },
});

// Browser: the session lives in document.cookie, so the server sees it too.
const browser = createBrowserClient(URL, PUBLIC_KEY);
```

Large sessions are split across several cookies (`name.0`, `name.1`, …). `serializeCookie(name, value, options)` builds a `Set-Cookie` header for frameworks without a cookie API.

## Errors

```ts
const { error } = await bauta.from('todos').select('*');
if (error) {
  error.status; // HTTP status (0 for network failures)
  error.code; // e.g. 'invalid_credentials', 'rate_limited'
  error.requestId; // include this when reporting a problem
}
```
