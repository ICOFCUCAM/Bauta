import { createClient } from '@/lib/bauta/server';
import { addTodo, deleteTodo, signIn, signOut, signUp, toggleTodo } from './actions';

export const dynamic = 'force-dynamic';

export default async function Page({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams;
  const bauta = await createClient();
  const { data: user } = await bauta.auth.getUser();

  if (!user)
    return (
      <main>
        <h1>Todos</h1>
        {error && <p role="alert">{error}</p>}
        <form>
          <label>
            Email <input name="email" type="email" autoComplete="email" required />
          </label>{' '}
          <label>
            Password <input name="password" type="password" autoComplete="current-password" required minLength={8} />
          </label>{' '}
          <button formAction={signIn}>Sign in</button> <button formAction={signUp}>Sign up</button>
        </form>
      </main>
    );

  const { data: todos } = await bauta.from('todos').select('id, title, done').order('id');
  return (
    <main>
      <h1>Todos</h1>
      <div>
        Signed in as {user.email}{' '}
        <form action={signOut} style={{ display: 'inline' }}>
          <button>Sign out</button>
        </form>
      </div>
      {error && <p role="alert">{error}</p>}
      <form action={addTodo}>
        <input name="title" aria-label="New todo" required maxLength={500} /> <button>Add</button>
      </form>
      <ul>
        {(todos ?? []).map((t) => (
          <li key={t.id}>
            <form action={toggleTodo} style={{ display: 'inline' }}>
              <input type="hidden" name="id" value={t.id} />
              <input type="hidden" name="done" value={String(t.done)} />
              <button aria-label={`${t.done ? 'Reopen' : 'Finish'} ${t.title}`}>{t.done ? '☑' : '☐'}</button>
            </form>{' '}
            <span style={{ textDecoration: t.done ? 'line-through' : undefined }}>{t.title}</span>{' '}
            <form action={deleteTodo} style={{ display: 'inline' }}>
              <input type="hidden" name="id" value={t.id} />
              <button aria-label={`Delete ${t.title}`}>Delete</button>
            </form>
          </li>
        ))}
      </ul>
    </main>
  );
}
