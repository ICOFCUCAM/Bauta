# Next.js todos

Sign up, sign in and keep a todo list, with the Next.js App Router and `@bauta/client`.

- `lib/bauta/server.ts`: a client for server components and server actions, with the session in cookies.
- `proxy.ts`: refreshes the session cookies before each page.
- `app/actions.ts`: server actions for signing in and out and changing todos.
- `app/page.tsx`: the page, rendered on the server for the signed-in user.

No query filters by user: row level security on `todos` (see `../bauta/migrations`) does that.

```bash
npm run build:client          # in the repository root, once: builds packages/client
cd examples/nextjs-todos
cp .env.example .env.local    # then paste the anon key from `npx bauta keys`
npm install
npm run dev                   # http://localhost:3000
```

In your own app, install the client from npm or with the command Studio's Connect page shows instead of the `file:` dependency.
