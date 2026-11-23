# @stopalava/client

The official JavaScript/TypeScript client for [Stopalava](https://github.com/ICOFCUCAM/stopalava).

It has no dependencies, is fully typed, and runs in browsers, Node.js 20+, Deno and Bun. Calls resolve to `{ data, error }` and never throw for API errors.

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
```

## Realtime

```ts
const unsubscribe = stopalava.realtime.subscribe<Todo>(
  { table: 'todos', event: 'INSERT', filter: { done: 'eq.false' } },
  (change) => console.log(change.event, change.record),
);
```

The client connects on the first subscription, reconnects with backoff, re-subscribes, and uses a fresh token on each reconnect. Row-level security applies to every event.

## Errors

```ts
const { error } = await stopalava.from('todos').select('*');
if (error) {
  error.status; // HTTP status (0 for network failures)
  error.code; // e.g. 'invalid_credentials', 'rate_limited'
  error.requestId; // include this when reporting a problem
}
```
