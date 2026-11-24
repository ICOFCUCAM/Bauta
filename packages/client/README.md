# @stopalava/client

The official JavaScript/TypeScript client for [Stopalava](https://github.com/ICOFCUCAM/stopalava).

It has no dependencies, is fully typed, and runs in browsers, Node.js 20+, Deno and Bun. Calls resolve to `{ data, error }` and never throw for API errors.

Not yet on npm (`npm install @stopalava/client` will work once it is published). Until then, build a package from a clone of the repository and install that:

```bash
npm pack ./packages/client          # writes stopalava-client-<version>.tgz
npm install ./stopalava-client-*.tgz
```

It ships as an ES module and as CommonJS (`require('@stopalava/client')`), with type declarations for both.

```ts
import { createClient } from '@stopalava/client';

const stopalava = createClient('https://api.example.com', ANON_KEY, {
  storage: localStorage, // keep users signed in across reloads (optional)
});
```

## Auth

```ts
const { data, error } = await stopalava.auth.signUp({ email, password, data: { name: 'Ada' } });
await stopalava.auth.signInWithPassword({ email, password });
await stopalava.auth.updateUser({ data: { theme: 'dark' } });
await stopalava.auth.signOut(); // or { scope: 'global' }

stopalava.auth.onAuthStateChange((event, session) => {
  // SIGNED_IN | SIGNED_OUT | TOKEN_REFRESHED | USER_UPDATED
});
```

Access tokens are refreshed automatically before they expire. Concurrent requests share a single refresh.

Pass the generated `Database` type (`npm run gen:types`) for typed tables, columns and functions:

```ts
import type { Database } from './database.types';
const stopalava = createClient<Database>(URL, ANON_KEY);
const { data } = await stopalava.from('todos').select('*'); // data: Database['public']['Tables']['todos']['Row'][]
```

## More sign-in methods

```ts
// Magic link + 6-digit code
await stopalava.auth.signInWithOtp({ email });
await stopalava.auth.verifyOtp({ email, token: '123456', type: 'email' });

// OAuth (PKCE by default). On the callback page:
await stopalava.auth.signInWithOAuth({
  provider: 'github',
  options: { redirectTo: 'https://app.example.com/callback' },
});
await stopalava.auth.getSessionFromUrl(); // exchanges ?code= or reads #access_token=

// Anonymous, password reset, sessions
await stopalava.auth.signInAnonymously();
await stopalava.auth.resetPasswordForEmail(email, { redirectTo: 'https://app.example.com/reset' });
const { data: sessions } = await stopalava.auth.listSessions();
```

## Multi-factor authentication

```ts
const { data: factor } = await stopalava.auth.mfa.enroll({ friendlyName: 'Phone' });
// show factor.totp.uri as a QR code, then:
await stopalava.auth.mfa.challengeAndVerify({ factorId: factor.id, code: '123456' }); // session is now aal2
const { data: aal } = await stopalava.auth.mfa.getAuthenticatorAssuranceLevel();
```

## Database

```ts
type Todo = { id: number; title: string; done: boolean; tags: string[] };

const { data, error, count } = await stopalava
  .from<Todo>('todos')
  .select('id,title', { count: 'exact' })
  .eq('done', false)
  .contains('tags', ['work'])
  .order('id', { ascending: false })
  .range(0, 19);

await stopalava.from<Todo>('todos').insert({ title: 'Ship it' }).select();
await stopalava.from<Todo>('todos').update({ done: true }).eq('id', 1);
await stopalava.from<Todo>('todos').upsert({ id: 1, title: 'Renamed' });
await stopalava.from<Todo>('todos').delete().in('id', [1, 2]);

const { data: todo } = await stopalava.from<Todo>('todos').select('*').eq('id', 1).single();
const { data: total } = await stopalava.rpc<number>('todo_count');
```

Filters: `eq neq gt gte lt lte like ilike is in contains containedBy textSearch not or`, plus `filter(column, op, value)` for anything else.

## Storage

```ts
const avatars = stopalava.storage.from('avatars');
await avatars.upload(`${userId}/me.png`, file, { upsert: true });
const { data: blob } = await avatars.download(`${userId}/me.png`);
const { data: link } = await avatars.createSignedUrl(`${userId}/me.png`, 3600);
const url = stopalava.storage.from('public-assets').getPublicUrl('logo.png');
await avatars.move('old.png', 'new.png');
// Resized on the fly (WebP, 200px wide); also works with download() and createSignedUrl()
const thumb = stopalava.storage
  .from('public-assets')
  .getPublicUrl('hero.jpg', { transform: { width: 200, format: 'webp' } });
const { data: upload } = await avatars.createSignedUploadUrl('incoming/photo.png'); // hand to a browser
await stopalava.storage.from('avatars').uploadToSignedUrl('incoming/photo.png', upload.token, file);
```

## Realtime: Broadcast and Presence

```ts
const room = stopalava.channel('room:42', { private: true, presence: { key: userId } });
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
const unsubscribe = stopalava.realtime.subscribe<Todo>(
  { table: 'todos', event: 'INSERT', filter: { done: 'eq.false' } },
  (change) => console.log(change.event, change.record),
);
```

The client connects on the first subscription, reconnects with backoff, re-subscribes, and uses a fresh token on each reconnect. Row-level security applies to every event.

## Server-side rendering

Keep the session in cookies, so the server (Next.js, SvelteKit, Remix, Astro, Express…) and the browser share one signed-in user:

```ts
import { createServerClient, createBrowserClient } from '@stopalava/client';

// Server: a route handler, server component or action (Next.js shown).
const cookieStore = await cookies();
const stopalava = createServerClient(URL, PUBLIC_KEY, {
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
const { error } = await stopalava.from('todos').select('*');
if (error) {
  error.status; // HTTP status (0 for network failures)
  error.code; // e.g. 'invalid_credentials', 'rate_limited'
  error.requestId; // include this when reporting a problem
}
```
