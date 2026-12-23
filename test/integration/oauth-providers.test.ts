import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http';
import type { Server } from '../../src/server.js';
import { PROVIDERS } from '../../src/auth/providers.js';
import { FakeIdp } from './fake-idp.js';
import { freshServer, newIp } from './helpers.js';

/**
 * One test per sign-in provider that had none of its own: the authorize redirect carries the
 * provider's parameters, the code is exchanged the way that provider expects, and its profile
 * (in that provider's own shape) maps to the user's email, verification, name and avatar.
 *
 * Plain OAuth providers talk to a local fake at the same paths as the real API (only the origin
 * changes); OpenID Connect providers talk to FakeIdp, which signs real ID tokens.
 */
let s: Server;
let anon: string;
let idp: FakeIdp;
let fake: HttpServer;
let fakeUrl: string;
const ENV: Record<string, string> = {};
const requests: { provider: string; path: string; headers: IncomingHttpHeaders; form?: URLSearchParams }[] = [];

/** What each provider's profile endpoints answer, in its own format. */
const PROFILES: Record<string, Record<string, unknown>> = {
  bitbucket: {
    '/2.0/user': {
      uuid: '{b1}',
      account_id: 'acc-1',
      username: 'bb_user',
      display_name: 'Bit Bucket',
      links: { avatar: { href: 'https://bitbucket.example/a.png' } },
    },
    '/2.0/user/emails': {
      values: [
        { email: 'other@example.com', is_primary: false, is_confirmed: true },
        { email: 'BB@Example.com', is_primary: true, is_confirmed: true },
      ],
    },
  },
  facebook: {
    '/v19.0/me': {
      id: 'fb-1',
      name: 'Face Book',
      email: 'FB@example.com',
      picture: { data: { url: 'https://fb.example/p.jpg' } },
    },
  },
  figma: {
    '/v1/me': { id: 'fg-1', handle: 'figgy', email: 'figgy@example.com', img_url: 'https://figma.example/i.png' },
  },
  google: {
    '/v1/userinfo': {
      sub: 'g-1',
      email: 'Gee@Example.com',
      email_verified: true,
      name: 'Gee Oogle',
      picture: 'https://google.example/g.png',
    },
  },
  twitch: {
    '/helix/users': {
      data: [
        {
          id: 'tw-1',
          login: 'twitchy',
          display_name: 'Twitchy',
          email: 'twitchy@example.com',
          profile_image_url: 'https://twitch.example/t.png',
        },
      ],
    },
  },
  spotify: {
    '/v1/me': {
      id: 'sp-1',
      display_name: 'Spot',
      email: 'spot@example.com',
      country: 'SE',
      images: [{ url: 'https://spotify.example/s.png' }],
    },
  },
};
const PLAIN = Object.keys(PROFILES);
const OIDC = ['gitlab', 'kakao', 'linkedin'];

before(async () => {
  idp = await new FakeIdp().start();
  fake = createHttp((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const [, provider, ...rest] = url.pathname.split('/');
      const path = `/${rest.join('/')}`;
      res.setHeader('content-type', 'application/json');
      const tokenPath = new URL(PROVIDERS[provider]?.tokenUrl ?? 'http://x/none').pathname;
      if (req.method === 'POST' && path === tokenPath) {
        const form = new URLSearchParams(body);
        requests.push({ provider, path, headers: req.headers, form });
        const basic = req.headers.authorization?.startsWith('Basic ')
          ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString()
          : null;
        const secret = basic ? basic.split(':')[1] : form.get('client_secret');
        if (form.get('code') !== `good-${provider}` || secret !== `${provider}-secret`) {
          res.statusCode = 400;
          return res.end(JSON.stringify({ error: 'invalid_grant' }));
        }
        return res.end(JSON.stringify({ access_token: `${provider}-token`, token_type: 'bearer' }));
      }
      requests.push({ provider, path: path + url.search, headers: req.headers });
      if (req.headers.authorization !== `Bearer ${provider}-token`) {
        res.statusCode = 401;
        return res.end('{}');
      }
      const answer = PROFILES[provider]?.[path];
      if (!answer) {
        res.statusCode = 404;
        return res.end('{}');
      }
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
  // Each provider's own endpoints, moved to the fake: same path and query, another origin.
  const moved = (provider: string, real: string | undefined) => {
    const u = new URL(real!);
    return `${fakeUrl}/${provider}${u.pathname}${u.search}`;
  };
  Object.assign(ENV, { SITE_URL: 'https://app.example.com' });
  for (const p of PLAIN) {
    const def = PROVIDERS[p];
    const P = p.toUpperCase();
    Object.assign(ENV, {
      [`AUTH_${P}_CLIENT_ID`]: `${p}-client`,
      [`AUTH_${P}_SECRET`]: `${p}-secret`,
      [`AUTH_${P}_AUTHORIZE_URL`]: moved(p, def.authorizeUrl),
      [`AUTH_${P}_TOKEN_URL`]: moved(p, def.tokenUrl),
      [`AUTH_${P}_USERINFO_URL`]: moved(p, def.userinfoUrl),
      ...(def.emailsUrl && { [`AUTH_${P}_EMAILS_URL`]: moved(p, def.emailsUrl) }),
    });
  }
  for (const p of OIDC) {
    const P = p.toUpperCase();
    Object.assign(ENV, {
      [`AUTH_${P}_CLIENT_ID`]: `${p}-client`,
      [`AUTH_${P}_SECRET`]: `${p}-secret`,
      [`AUTH_${P}_ISSUER`]: idp.issuer(p),
    });
  }
  s = await freshServer('bauta_test_oauth_providers', ENV);
  anon = await s.ctx.jwt.anonKey;
});

after(async () => {
  await s?.close();
  idp?.stop();
  fake?.close();
  for (const k of Object.keys(ENV)) delete process.env[k];
});

/** /authorize: the redirect to the provider, checked for what every provider needs. */
async function authorize(provider: string) {
  const start = await s.app.inject({
    url: `/auth/v1/authorize?provider=${provider}&redirect_to=https://app.example.com/after`,
    remoteAddress: newIp(),
  });
  assert.equal(start.statusCode, 302, start.body);
  const to = new URL(start.headers.location as string);
  const def = PROVIDERS[provider];
  assert.equal(to.searchParams.get('client_id'), `${provider}-client`);
  assert.equal(to.searchParams.get('response_type'), 'code');
  assert.match(to.searchParams.get('redirect_uri') ?? '', /\/auth\/v1\/callback$/);
  assert.equal(to.searchParams.get('scope'), def.scopes || null);
  assert.ok(to.searchParams.get('state'));
  // PKCE where the provider supports it, never where it doesn't.
  assert.equal(to.searchParams.get('code_challenge_method'), def.pkce ? 'S256' : null, provider);
  assert.equal(Boolean(to.searchParams.get('code_challenge')), def.pkce, provider);
  return to;
}
async function callback(state: string, code: string) {
  const back = await s.app.inject({
    url: `/auth/v1/callback?${new URLSearchParams({ code, state })}`,
    remoteAddress: newIp(),
  });
  assert.equal(back.statusCode, 303, back.body);
  const hash = new URLSearchParams(new URL(back.headers.location as string).hash.slice(1));
  assert.equal(hash.get('error'), null, hash.get('error_description') ?? '');
  const me = await s.app.inject({
    url: '/auth/v1/user',
    remoteAddress: newIp(),
    headers: { apikey: anon, authorization: `Bearer ${hash.get('access_token')}` },
  });
  assert.equal(me.statusCode, 200, me.body);
  return me.json() as {
    email: string | null;
    email_confirmed_at: string | null;
    user_metadata: { full_name?: string; avatar_url?: string };
    identities: { provider: string; identity_data: Record<string, unknown> }[];
  };
}

/** Sign in with a plain OAuth provider; returns the redirect, the token request and the user. */
async function plainSignIn(provider: string) {
  const to = await authorize(provider);
  const def = PROVIDERS[provider];
  const real = new URL(def.authorizeUrl!);
  assert.equal(to.origin + to.pathname, `${fakeUrl}/${provider}${real.pathname}`);
  const user = await callback(to.searchParams.get('state')!, `good-${provider}`);
  const token = requests.filter((r) => r.provider === provider && r.form).at(-1)!;
  assert.equal(token.path, new URL(def.tokenUrl!).pathname);
  assert.equal(token.form!.get('grant_type'), 'authorization_code');
  assert.equal(token.form!.get('code'), `good-${provider}`);
  assert.equal(token.form!.get('redirect_uri'), to.searchParams.get('redirect_uri'));
  assert.equal(token.form!.get('client_id'), `${provider}-client`);
  assert.equal(Boolean(token.form!.get('code_verifier')), def.pkce);
  if (def.tokenAuth === 'basic') {
    assert.equal(token.form!.get('client_secret'), null, 'the secret goes in the Authorization header only');
    assert.equal(
      token.headers.authorization,
      `Basic ${Buffer.from(`${provider}-client:${provider}-secret`).toString('base64')}`,
    );
  } else assert.equal(token.form!.get('client_secret'), `${provider}-secret`);
  const calls = requests.filter((r) => r.provider === provider && !r.form).map((r) => r.path);
  return { to, user, calls };
}

test('Bitbucket (152): the confirmed primary address from /user/emails', async () => {
  const { user, calls } = await plainSignIn('bitbucket');
  assert.deepEqual(calls.slice(-2), ['/2.0/user', '/2.0/user/emails']);
  assert.equal(user.email, 'bb@example.com');
  assert.ok(user.email_confirmed_at);
  assert.equal(user.user_metadata.full_name, 'Bit Bucket');
  assert.equal(user.user_metadata.avatar_url, 'https://bitbucket.example/a.png');
  assert.equal(user.identities[0].provider, 'bitbucket');
  assert.equal(user.identities[0].identity_data.username, 'bb_user');
});

test('Facebook (154): the Graph API /me with its fields, picture from picture.data.url', async () => {
  const { user, calls } = await plainSignIn('facebook');
  assert.equal(calls.at(-1), '/v19.0/me?fields=id,name,email,picture.type(large)');
  assert.equal(user.email, 'fb@example.com');
  assert.ok(user.email_confirmed_at, 'Facebook only returns confirmed addresses');
  assert.equal(user.user_metadata.full_name, 'Face Book');
  assert.equal(user.user_metadata.avatar_url, 'https://fb.example/p.jpg');
});

test('Figma (155): client credentials as HTTP Basic, the handle as the name', async () => {
  const { user, calls } = await plainSignIn('figma');
  assert.equal(calls.at(-1), '/v1/me');
  assert.equal(user.email, 'figgy@example.com');
  assert.ok(user.email_confirmed_at);
  assert.equal(user.user_metadata.full_name, 'figgy');
  assert.equal(user.user_metadata.avatar_url, 'https://figma.example/i.png');
});

test('Google (158): the userinfo endpoint, email_verified decides confirmation', async () => {
  const { user, calls } = await plainSignIn('google');
  assert.equal(calls.at(-1), '/v1/userinfo');
  assert.equal(user.email, 'gee@example.com');
  assert.ok(user.email_confirmed_at);
  assert.equal(user.user_metadata.full_name, 'Gee Oogle');
  assert.equal(user.user_metadata.avatar_url, 'https://google.example/g.png');
  // An unverified Google address is kept on the identity only.
  (PROFILES.google['/v1/userinfo'] as Record<string, unknown>).sub = 'g-2';
  (PROFILES.google['/v1/userinfo'] as Record<string, unknown>).email = 'unverified@example.com';
  (PROFILES.google['/v1/userinfo'] as Record<string, unknown>).email_verified = false;
  const second = await plainSignIn('google');
  assert.equal(second.user.email, null);
  assert.equal(second.user.identities[0].identity_data.email, 'unverified@example.com');
  assert.equal(second.user.identities[0].identity_data.email_verified, false);
});

test('Twitch (163): Helix users with the Client-Id header, first entry of data', async () => {
  const { user, calls } = await plainSignIn('twitch');
  assert.equal(calls.at(-1), '/helix/users');
  const helix = requests.filter((r) => r.provider === 'twitch' && r.path === '/helix/users').at(-1)!;
  assert.equal(helix.headers['client-id'], 'twitch-client');
  assert.equal(user.email, 'twitchy@example.com');
  assert.ok(user.email_confirmed_at);
  assert.equal(user.user_metadata.full_name, 'Twitchy');
  assert.equal(user.user_metadata.avatar_url, 'https://twitch.example/t.png');
  assert.equal(user.identities[0].identity_data.login, 'twitchy');
});

test('Spotify (168): its addresses are unverified, so kept on the identity only', async () => {
  const { user, calls } = await plainSignIn('spotify');
  assert.equal(calls.at(-1), '/v1/me');
  assert.equal(user.email, null);
  assert.equal(user.email_confirmed_at, null);
  assert.equal(user.identities[0].identity_data.email, 'spot@example.com');
  assert.equal(user.identities[0].identity_data.email_verified, false);
  assert.equal(user.user_metadata.full_name, 'Spot');
  assert.equal(user.user_metadata.avatar_url, 'https://spotify.example/s.png');
  assert.equal(user.identities[0].identity_data.country, 'SE');
});

/** Sign in with an OpenID Connect provider: discovery, nonce, signed ID token. */
async function oidcSignIn(provider: string, claims: Record<string, unknown>) {
  const to = await authorize(provider);
  assert.equal(to.origin + to.pathname, `${idp.issuer(provider)}/authorize`);
  const nonce = to.searchParams.get('nonce')!;
  assert.ok(nonce.length >= 32);
  const code = idp.approve(provider, { aud: `${provider}-client`, nonce, ...claims });
  const user = await callback(to.searchParams.get('state')!, code);
  const token = idp.tokenRequests.at(-1)!;
  assert.equal(token.issuer, idp.issuer(provider));
  assert.equal(token.form.get('client_id'), `${provider}-client`);
  assert.equal(token.form.get('client_secret'), `${provider}-secret`);
  assert.equal(token.form.get('grant_type'), 'authorization_code');
  assert.equal(Boolean(token.form.get('code_verifier')), PROVIDERS[provider].pkce);
  return user;
}

test('GitLab (157): OpenID Connect with PKCE, standard claims', async () => {
  const user = await oidcSignIn('gitlab', {
    sub: 'gl-1',
    email: 'GL@example.com',
    email_verified: true,
    name: 'Git Lab',
    picture: 'https://gitlab.example/a.png',
  });
  assert.equal(user.email, 'gl@example.com');
  assert.ok(user.email_confirmed_at);
  assert.equal(user.user_metadata.full_name, 'Git Lab');
  assert.equal(user.user_metadata.avatar_url, 'https://gitlab.example/a.png');
  assert.equal(user.identities[0].provider, 'gitlab');
});

test('Kakao (159): OpenID Connect; an address Kakao has not verified is not confirmed', async () => {
  const user = await oidcSignIn('kakao', {
    sub: 'kk-1',
    email: 'kakao@example.com',
    email_verified: false,
    nickname: 'kk',
    name: 'Ka Kao',
    picture: 'https://kakao.example/p.png',
  });
  assert.equal(user.email, null);
  assert.equal(user.identities[0].identity_data.email, 'kakao@example.com');
  assert.equal(user.user_metadata.full_name, 'Ka Kao');
  assert.equal(user.user_metadata.avatar_url, 'https://kakao.example/p.png');
});

test('LinkedIn (161): OpenID Connect without PKCE, name from given and family names', async () => {
  const user = await oidcSignIn('linkedin', {
    sub: 'li-1',
    email: 'li@example.com',
    email_verified: 'true',
    given_name: 'Linked',
    family_name: 'In',
    picture: 'https://linkedin.example/p.png',
  });
  assert.equal(user.email, 'li@example.com');
  assert.ok(user.email_confirmed_at, 'email_verified as the string "true" counts');
  assert.equal(user.user_metadata.full_name, 'Linked In');
  assert.equal(user.user_metadata.avatar_url, 'https://linkedin.example/p.png');
});

test('a wrong code or secret fails the exchange without creating anyone', async () => {
  const users = async () => Number((await s.ctx.db.query(`SELECT count(*) AS n FROM auth.users`)).rows[0].n);
  const before = await users();
  for (const provider of ['bitbucket', 'figma']) {
    const to = await authorize(provider);
    const back = await s.app.inject({
      url: `/auth/v1/callback?${new URLSearchParams({ code: 'stolen', state: to.searchParams.get('state')! })}`,
      remoteAddress: newIp(),
    });
    assert.equal(back.statusCode, 303);
    const hash = new URLSearchParams(new URL(back.headers.location as string).hash.slice(1));
    assert.ok(hash.get('error'), provider);
    assert.match(hash.get('error_description') ?? '', /HTTP 400/);
  }
  assert.equal(await users(), before);
});
