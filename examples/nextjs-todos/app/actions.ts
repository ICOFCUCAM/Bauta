'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { createClient } from '@/lib/bauta/server';

const field = (form: FormData, name: string) => String(form.get(name) ?? '').trim();
const fail = (message: string) => redirect(`/?error=${encodeURIComponent(message)}`);

export async function signUp(form: FormData) {
  const bauta = await createClient();
  const { error } = await bauta.auth.signUp({ email: field(form, 'email'), password: field(form, 'password') });
  if (error) fail(error.message);
  revalidatePath('/');
}

export async function signIn(form: FormData) {
  const bauta = await createClient();
  const { error } = await bauta.auth.signInWithPassword({
    email: field(form, 'email'),
    password: field(form, 'password'),
  });
  if (error) fail(error.message);
  revalidatePath('/');
}

export async function signOut() {
  const bauta = await createClient();
  await bauta.auth.signOut();
  revalidatePath('/');
}

export async function addTodo(form: FormData) {
  const bauta = await createClient();
  // user_id defaults to auth.uid(); the policy refuses rows for anyone else.
  const { error } = await bauta.from('todos').insert({ title: field(form, 'title') });
  if (error) fail(error.message);
  revalidatePath('/');
}

export async function toggleTodo(form: FormData) {
  const bauta = await createClient();
  const { error } = await bauta
    .from('todos')
    .update({ done: field(form, 'done') !== 'true' })
    .eq('id', Number(field(form, 'id')));
  if (error) fail(error.message);
  revalidatePath('/');
}

export async function deleteTodo(form: FormData) {
  const bauta = await createClient();
  const { error } = await bauta
    .from('todos')
    .delete()
    .eq('id', Number(field(form, 'id')));
  if (error) fail(error.message);
  revalidatePath('/');
}
