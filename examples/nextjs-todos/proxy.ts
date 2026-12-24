import { NextResponse, type NextRequest } from 'next/server';
import { createServerClient } from '@bauta/client';
import { cookieOptions } from './lib/bauta/server';

// Runs before every page: refreshes the session cookies when the access token is close to expiry.
export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });
  const bauta = createServerClient(process.env.NEXT_PUBLIC_BAUTA_URL!, process.env.NEXT_PUBLIC_BAUTA_ANON_KEY!, {
    cookieOptions,
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (list) => {
        for (const { name, value } of list) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of list) response.cookies.set(name, value, options);
      },
    },
  });
  await bauta.auth.getUser();
  return response;
}

export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'] };
