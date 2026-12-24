# Bauta starters

Three small apps on the same table, each tested in CI against a real Bauta server:

| Starter                          | What it shows                                                                                       | Tested by                                                         |
| -------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [`nextjs-todos`](nextjs-todos)   | Next.js App Router: sign-up and sign-in with server actions, the session in cookies, per-user todos | `test/smoke/examples.test.ts` (built, started, used in a browser) |
| [`python-todos`](python-todos)   | A command-line app with the Python client; the session kept in a file only you can read             | `examples/python-todos/tests` (Python client CI job)              |
| [`flutter-todos`](flutter-todos) | A Flutter app; its data layer is a plain Dart package                                               | `packages/todos_core/test` (Dart client CI job)                   |

All three use [`bauta/migrations/0001_create_todos.sql`](bauta/migrations/0001_create_todos.sql): a `todos` table with row level security, so each signed-in user sees and changes only their own rows. Nothing in the starters filters by user; the database does it.

## Run them

This folder is a Bauta project. With Docker running:

```bash
cd examples
npx bauta start     # PostgreSQL and Bauta on localhost:54321, migrations applied
npx bauta keys      # the anon key the starters need
```

Then follow the README of the starter you want. The starters use the client libraries from this repository (`packages/client`, `clients/python`, `clients/dart`), so they always match the server you run.
