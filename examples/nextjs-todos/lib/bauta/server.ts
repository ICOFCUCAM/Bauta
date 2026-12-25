import { cookies } from 'next/headers';
import { createServerClient } from '@bauta/client';

/**
 * Only the server reads the session here, so its cookies are HttpOnly (out of reach of page
 * scripts) and, in production, Secure. proxy.ts writes them with the same options.
 */
export const cookieOptions = { httpOnly: true, secure: process.env.NODE_ENV === 'production' };

/**
 * A client for server components and server actions. The session lives in cookies, so every
 * request sees the same signed-in user, and row level security decides what that user can read.
 */
export async function createClient() {
  const store = await cookies();
  return createServerClient(process.env.NEXT_PUBLIC_BAUTA_URL!, process.env.NEXT_PUBLIC_BAUTA_ANON_KEY!, {
    cookieOptions,
    cookies: {
      getAll: () => store.getAll(),
      setAll: (list) => {
        // Server components can't set cookies (proxy.ts refreshes them); server actions can.
        try {
          for (const { name, value, options } of list) store.set(name, value, options);
        } catch {
          // Called from a server component.
        }
      },
    },
  });
}
