import { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import type { OAuthProviderConfig } from '../config.js';
import { ApiError } from '../rest/query.js';
import { oauth1Fetch, type OAuth1Credentials } from './oauth1.js';

export interface Profile {
  id: string;
  email: string | null;
  emailVerified: boolean;
  name?: string;
  avatarUrl?: string;
  raw: Record<string, unknown>;
}

export type Http = (url: string, init?: RequestInit) => Promise<unknown>;

export interface ProviderDef {
  label: string;
  scopes: string;
  /** Send PKCE to the provider (not every provider supports it). */
  pkce: boolean;
  // Plain OAuth 2 providers: fixed endpoints and a profile request.
  authorizeUrl?: string;
  tokenUrl?: string;
  userinfoUrl?: string;
  emailsUrl?: string;
  profile?: (http: Http, token: string, conf: ResolvedConf) => Promise<Profile>;
  // OpenID Connect: endpoints come from the issuer's discovery document, and the
  // identity from the signed ID token. Also enables native sign-in with an ID token.
  issuer?: (conf: OAuthProviderConfig) => string;
  /** Whether the token's `iss` is acceptable (default: equal to the issuer). */
  issuerMatches?: (iss: string, claims: JWTPayload, conf: OAuthProviderConfig) => boolean;
  fromClaims?: (claims: JWTPayload, conf: OAuthProviderConfig) => Profile;
  authorizeParams?: Record<string, string>;
  /** Send the client id and secret as HTTP Basic authentication to the token endpoint (Notion, X, Zoom). */
  tokenAuth?: 'basic';
  /** The identity comes in the token response itself (WorkOS). */
  profileFromToken?: (tokenResponse: Record<string, unknown>) => Profile;
  /** Query parameters an app may pass through /authorize to the provider (e.g. a WorkOS connection). */
  passThrough?: string[];
  /** The provider can't work without an issuer setting (Keycloak). */
  needsIssuer?: boolean;
  /** The scope parameter's name, when not `scope` (legacy Slack asks for user scopes). */
  scopeParam?: string;
  /** Where the access token is in the token response, when not at `access_token` (legacy Slack). */
  accessTokenFrom?: (tokenResponse: Record<string, unknown>) => string | undefined;
  /**
   * OAuth 1.0a (the deprecated Twitter sign-in): a request token, the user's approval, then an
   * access token and secret; every request signed with HMAC-SHA1 (src/auth/oauth1.ts).
   */
  oauth1?: {
    requestTokenUrl: string;
    /** Where the user approves (authorizeUrl, AUTH_<P>_AUTHORIZE_URL, overrides it). */
    authorizeUrl: string;
    /** The access token step (AUTH_<P>_TOKEN_URL overrides it). */
    accessTokenUrl: string;
    /** The profile, from a signed request (userinfoUrl). */
    profile: (creds: OAuth1Credentials, conf: ResolvedConf) => Promise<Profile>;
  };
  /** Deprecated by the provider: shown as such, with the provider to use instead. */
  deprecated?: string;
}

export type ResolvedConf = OAuthProviderConfig & { userinfoUrl: string; emailsUrl?: string };

/** A JSON answer from a provider's API that reports errors in the body (Slack's {"ok": false}). */
const parseJson = (text: string) => {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error('provider returned something other than JSON');
  }
};

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const truthy = (v: unknown) => v === true || v === 'true';

/** Standard OpenID Connect claims. */
function standardProfile(c: JWTPayload): Profile {
  const email = str(c.email)?.toLowerCase() ?? null;
  return {
    id: String(c.sub),
    email,
    emailVerified: Boolean(email) && truthy(c.email_verified),
    name: str(c.name) ?? ([str(c.given_name), str(c.family_name)].filter(Boolean).join(' ') || undefined),
    avatarUrl: str(c.picture),
    raw: { name: c.name, picture: c.picture, preferred_username: c.preferred_username },
  };
}

/** Microsoft's personal-account (MSA) tenant. */
const MSA_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const MULTI_TENANT = new Set(['common', 'organizations', 'consumers']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PROVIDERS: Record<string, ProviderDef> = {
  github: {
    label: 'GitHub',
    pkce: true,
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    userinfoUrl: 'https://api.github.com/user',
    emailsUrl: 'https://api.github.com/user/emails',
    scopes: 'read:user user:email',
    async profile(http, token, p) {
      const auth = { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } };
      const u = (await http(p.userinfoUrl, auth)) as Record<string, unknown>;
      // The profile email may be unset or unverified; use the verified primary address.
      const emails = (await http(p.emailsUrl!, auth)) as { email: string; primary: boolean; verified: boolean }[];
      const primary = Array.isArray(emails) ? emails.find((e) => e.primary && e.verified) : undefined;
      return {
        id: String(u.id),
        email: primary?.email.toLowerCase() ?? null,
        emailVerified: Boolean(primary),
        name: (u.name as string) ?? (u.login as string),
        avatarUrl: u.avatar_url as string,
        raw: { login: u.login, name: u.name, avatar_url: u.avatar_url },
      };
    },
  },
  google: {
    label: 'Google',
    pkce: true,
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userinfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    scopes: 'openid email profile',
    async profile(http, token, p) {
      const u = (await http(p.userinfoUrl, { headers: { authorization: `Bearer ${token}` } })) as Record<
        string,
        unknown
      >;
      return {
        id: String(u.sub),
        email: typeof u.email === 'string' ? u.email.toLowerCase() : null,
        emailVerified: u.email_verified === true,
        name: u.name as string,
        avatarUrl: u.picture as string,
        raw: { name: u.name, picture: u.picture },
      };
    },
    // For native sign-in (Google One Tap, Android, iOS) with an ID token.
    issuer: (c) => c.issuer ?? 'https://accounts.google.com',
    issuerMatches: (iss, _claims, c) =>
      c.issuer ? iss === c.issuer : iss === 'https://accounts.google.com' || iss === 'accounts.google.com',
  },
  apple: {
    label: 'Apple',
    // Apple's web flow doesn't take PKCE; state, the nonce and the signed ID token protect it.
    pkce: false,
    scopes: 'name email',
    // Apple only returns the user's name and email with a POST back to the callback.
    authorizeParams: { response_mode: 'form_post' },
    issuer: (c) => c.issuer ?? 'https://appleid.apple.com',
    fromClaims(c) {
      const p = standardProfile(c);
      // "Hide my email" relay addresses are verified by Apple too.
      p.raw = { is_private_email: truthy(c.is_private_email) };
      return p;
    },
  },
  azure: {
    label: 'Microsoft',
    pkce: true,
    scopes: 'openid email profile',
    issuer: (c) => c.issuer ?? `https://login.microsoftonline.com/${c.tenant ?? 'common'}/v2.0`,
    // Multi-tenant apps get tokens from each user's own tenant: the issuer must name that tenant.
    issuerMatches(iss, claims, c) {
      if (c.issuer || !MULTI_TENANT.has(c.tenant ?? 'common')) {
        return iss === (c.issuer ?? `https://login.microsoftonline.com/${c.tenant}/v2.0`);
      }
      const tid = String(claims.tid ?? '');
      if (!UUID_RE.test(tid)) return false;
      if (c.tenant === 'consumers' && tid !== MSA_TENANT) return false;
      return iss === `https://login.microsoftonline.com/${tid}/v2.0`;
    },
    fromClaims(c) {
      const p = standardProfile(c);
      // "nOAuth": in work and school tenants, anyone with admin rights can set any email on an
      // account, so the email claim alone proves nothing. Trust it only when Microsoft says the
      // domain owner verified it (the optional xms_edov claim), or for personal accounts.
      p.emailVerified = Boolean(p.email) && (truthy(c.xms_edov) || c.tid === MSA_TENANT);
      p.raw = { ...p.raw, tid: c.tid, oid: c.oid };
      return p;
    },
  },
  gitlab: {
    label: 'GitLab',
    pkce: true,
    scopes: 'openid email profile',
    issuer: (c) => c.issuer ?? 'https://gitlab.com',
  },
  slack: {
    label: 'Slack',
    pkce: false,
    scopes: 'openid email profile',
    issuer: (c) => c.issuer ?? 'https://slack.com',
  },
  linkedin: {
    label: 'LinkedIn',
    pkce: false,
    scopes: 'openid email profile',
    issuer: (c) => c.issuer ?? 'https://www.linkedin.com/oauth',
  },
  discord: {
    label: 'Discord',
    pkce: true,
    authorizeUrl: 'https://discord.com/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/oauth2/token',
    userinfoUrl: 'https://discord.com/api/users/@me',
    scopes: 'identify email',
    async profile(http, token, p) {
      const u = (await http(p.userinfoUrl, { headers: { authorization: `Bearer ${token}` } })) as Record<
        string,
        unknown
      >;
      const email = str(u.email)?.toLowerCase() ?? null;
      return {
        id: String(u.id),
        email,
        emailVerified: Boolean(email) && u.verified === true,
        name: str(u.global_name) ?? str(u.username),
        avatarUrl: u.avatar ? `https://cdn.discordapp.com/avatars/${String(u.id)}/${String(u.avatar)}.png` : undefined,
        raw: { username: u.username, global_name: u.global_name },
      };
    },
  },
  bitbucket: {
    label: 'Bitbucket',
    pkce: false,
    authorizeUrl: 'https://bitbucket.org/site/oauth2/authorize',
    tokenUrl: 'https://bitbucket.org/site/oauth2/access_token',
    userinfoUrl: 'https://api.bitbucket.org/2.0/user',
    emailsUrl: 'https://api.bitbucket.org/2.0/user/emails',
    scopes: 'account email',
    async profile(http, token, p) {
      const auth = { headers: { authorization: `Bearer ${token}` } };
      const u = (await http(p.userinfoUrl, auth)) as Record<string, unknown>;
      const list = (await http(p.emailsUrl!, auth)) as {
        values?: { email: string; is_primary: boolean; is_confirmed: boolean }[];
      };
      const primary = list.values?.find((e) => e.is_primary && e.is_confirmed);
      const links = u.links as { avatar?: { href?: string } } | undefined;
      return {
        id: String(u.uuid ?? u.account_id),
        email: primary?.email.toLowerCase() ?? null,
        emailVerified: Boolean(primary),
        name: str(u.display_name) ?? str(u.username),
        avatarUrl: str(links?.avatar?.href),
        raw: { username: u.username, display_name: u.display_name },
      };
    },
  },
  facebook: {
    label: 'Facebook',
    pkce: true,
    authorizeUrl: 'https://www.facebook.com/v19.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v19.0/oauth/access_token',
    userinfoUrl: 'https://graph.facebook.com/v19.0/me?fields=id,name,email,picture.type(large)',
    scopes: 'email public_profile',
    async profile(http, token, p) {
      const u = (await http(p.userinfoUrl, { headers: { authorization: `Bearer ${token}` } })) as Record<
        string,
        unknown
      >;
      const email = str(u.email)?.toLowerCase() ?? null;
      const pic = u.picture as { data?: { url?: string } } | undefined;
      // Facebook only returns an address its owner confirmed.
      return {
        id: String(u.id),
        email,
        emailVerified: Boolean(email),
        name: str(u.name),
        avatarUrl: str(pic?.data?.url),
        raw: { name: u.name },
      };
    },
  },
  figma: {
    label: 'Figma',
    pkce: true,
    authorizeUrl: 'https://www.figma.com/oauth',
    tokenUrl: 'https://api.figma.com/v1/oauth/token',
    userinfoUrl: 'https://api.figma.com/v1/me',
    scopes: 'current_user:read',
    tokenAuth: 'basic',
    async profile(http, token, p) {
      const u = (await http(p.userinfoUrl, { headers: { authorization: `Bearer ${token}` } })) as Record<
        string,
        unknown
      >;
      const email = str(u.email)?.toLowerCase() ?? null;
      // Figma accounts can only be used once their email is verified.
      return {
        id: String(u.id),
        email,
        emailVerified: Boolean(email),
        name: str(u.handle),
        avatarUrl: str(u.img_url),
        raw: { handle: u.handle },
      };
    },
  },
  kakao: {
    label: 'Kakao',
    pkce: true,
    scopes: 'openid account_email profile_nickname profile_image',
    issuer: (c) => c.issuer ?? 'https://kauth.kakao.com',
  },
  keycloak: {
    label: 'Keycloak',
    pkce: true,
    scopes: 'openid email profile',
    issuer: (c) => c.issuer!,
    needsIssuer: true,
  },
  notion: {
    label: 'Notion',
    pkce: false,
    authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
    tokenUrl: 'https://api.notion.com/v1/oauth/token',
    userinfoUrl: 'https://api.notion.com/v1/users/me',
    scopes: '',
    tokenAuth: 'basic',
    authorizeParams: { owner: 'user' },
    async profile(http, token, p) {
      const me = (await http(p.userinfoUrl, {
        headers: { authorization: `Bearer ${token}`, 'notion-version': '2022-06-28' },
      })) as { bot?: { owner?: { user?: Record<string, unknown> } } };
      const u = me.bot?.owner?.user ?? {};
      const email = str((u.person as { email?: string } | undefined)?.email)?.toLowerCase() ?? null;
      return {
        id: String(u.id),
        email,
        emailVerified: Boolean(email),
        name: str(u.name),
        avatarUrl: str(u.avatar_url),
        raw: { name: u.name },
      };
    },
  },
  spotify: {
    label: 'Spotify',
    pkce: true,
    authorizeUrl: 'https://accounts.spotify.com/authorize',
    tokenUrl: 'https://accounts.spotify.com/api/token',
    userinfoUrl: 'https://api.spotify.com/v1/me',
    scopes: 'user-read-email user-read-private',
    async profile(http, token, p) {
      const u = (await http(p.userinfoUrl, { headers: { authorization: `Bearer ${token}` } })) as Record<
        string,
        unknown
      >;
      const images = u.images as { url?: string }[] | undefined;
      // Spotify says its email addresses are unverified: kept on the identity, never linked by.
      return {
        id: String(u.id),
        email: str(u.email)?.toLowerCase() ?? null,
        emailVerified: false,
        name: str(u.display_name),
        avatarUrl: str(images?.[0]?.url),
        raw: { display_name: u.display_name, country: u.country },
      };
    },
  },
  twitch: {
    label: 'Twitch',
    pkce: false,
    authorizeUrl: 'https://id.twitch.tv/oauth2/authorize',
    tokenUrl: 'https://id.twitch.tv/oauth2/token',
    userinfoUrl: 'https://api.twitch.tv/helix/users',
    scopes: 'user:read:email',
    async profile(http, token, p) {
      const r = (await http(p.userinfoUrl, {
        headers: { authorization: `Bearer ${token}`, 'client-id': p.clientId },
      })) as { data?: Record<string, unknown>[] };
      const u = r.data?.[0] ?? {};
      // Twitch returns the account's verified address only.
      const email = str(u.email)?.toLowerCase() ?? null;
      return {
        id: String(u.id),
        email,
        emailVerified: Boolean(email),
        name: str(u.display_name) ?? str(u.login),
        avatarUrl: str(u.profile_image_url),
        raw: { login: u.login, display_name: u.display_name },
      };
    },
  },
  twitter: {
    label: 'X / Twitter',
    pkce: true,
    authorizeUrl: 'https://x.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    userinfoUrl: 'https://api.x.com/2/users/me?user.fields=profile_image_url,name,username,confirmed_email',
    scopes: 'users.read tweet.read users.email offline.access',
    tokenAuth: 'basic',
    async profile(http, token, p) {
      const r = (await http(p.userinfoUrl, { headers: { authorization: `Bearer ${token}` } })) as {
        data?: Record<string, unknown>;
      };
      const u = r.data ?? {};
      const email = str(u.confirmed_email)?.toLowerCase() ?? null;
      return {
        id: String(u.id),
        email,
        emailVerified: Boolean(email),
        name: str(u.name) ?? str(u.username),
        avatarUrl: str(u.profile_image_url),
        raw: { username: u.username, name: u.name },
      };
    },
  },
  // Deprecated: Twitter's OAuth 1.0a sign-in (Supabase's "Twitter (Deprecated)"). Prefer `twitter` (X, OAuth 2.0).
  twitter_legacy: {
    label: 'Twitter (OAuth 1.0a)',
    deprecated: 'Deprecated by X: prefer X / Twitter (OAuth 2.0).',
    pkce: false,
    scopes: '',
    userinfoUrl: 'https://api.twitter.com/1.1/account/verify_credentials.json?include_email=true&skip_status=true',
    oauth1: {
      requestTokenUrl: 'https://api.twitter.com/oauth/request_token',
      authorizeUrl: 'https://api.twitter.com/oauth/authenticate',
      accessTokenUrl: 'https://api.twitter.com/oauth/access_token',
      async profile(creds, p) {
        const r = await oauth1Fetch('GET', p.userinfoUrl, creds);
        if (r.status !== 200) throw new Error(`provider returned HTTP ${r.status}`);
        const u = parseJson(r.text);
        // Twitter returns an address only once its owner has confirmed it.
        const email = str(u.email)?.toLowerCase() ?? null;
        return {
          id: String(u.id_str ?? u.id),
          email,
          emailVerified: Boolean(email),
          name: str(u.name) ?? str(u.screen_name),
          avatarUrl: str(u.profile_image_url_https),
          raw: { screen_name: u.screen_name, name: u.name },
        };
      },
    },
  },
  // Deprecated: "Sign in with Slack" before OpenID Connect (Supabase's "Slack (Deprecated)").
  // Prefer `slack` (Slack's OpenID Connect sign-in).
  slack_legacy: {
    label: 'Slack (legacy)',
    deprecated: 'Deprecated by Slack: prefer Slack (OpenID Connect).',
    pkce: false,
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    userinfoUrl: 'https://slack.com/api/users.identity',
    scopes: 'identity.basic,identity.email,identity.avatar',
    scopeParam: 'user_scope',
    // The user's token is under authed_user (the app's own token, if any, is at the top).
    accessTokenFrom: (t) => {
      if (t.ok === false) throw new ApiError(400, `Slack refused the code: ${String(t.error)}`, 'oauth_failed');
      return str((t.authed_user as { access_token?: unknown } | undefined)?.access_token);
    },
    async profile(http, token, p) {
      const r = (await http(p.userinfoUrl, { headers: { authorization: `Bearer ${token}` } })) as Record<
        string,
        unknown
      >;
      if (r.ok === false) throw new ApiError(400, `Slack refused the token: ${String(r.error)}`, 'oauth_failed');
      const u = (r.user ?? {}) as Record<string, unknown>;
      const team = (r.team ?? {}) as Record<string, unknown>;
      // Slack accounts have confirmed addresses (users.identity needs identity.email).
      const email = str(u.email)?.toLowerCase() ?? null;
      return {
        id: String(u.id),
        email,
        emailVerified: Boolean(email),
        name: str(u.name),
        avatarUrl: str(u.image_192) ?? str(u.image_72),
        raw: { name: u.name, team_id: team.id, team_name: team.name },
      };
    },
  },
  workos: {
    label: 'WorkOS',
    pkce: false,
    authorizeUrl: 'https://api.workos.com/sso/authorize',
    tokenUrl: 'https://api.workos.com/sso/token',
    scopes: '',
    passThrough: ['connection', 'organization', 'workos_provider', 'login_hint', 'domain_hint'],
    // The profile arrives with the token; the address comes from the organization's own identity provider.
    profileFromToken(t) {
      const u = (t.profile ?? {}) as Record<string, unknown>;
      const email = str(u.email)?.toLowerCase() ?? null;
      return {
        id: String(u.id),
        email,
        emailVerified: Boolean(email),
        name: [str(u.first_name), str(u.last_name)].filter(Boolean).join(' ') || undefined,
        raw: {
          connection_id: u.connection_id,
          connection_type: u.connection_type,
          organization_id: u.organization_id,
          idp_id: u.idp_id,
        },
      };
    },
  },
  zoom: {
    label: 'Zoom',
    pkce: true,
    authorizeUrl: 'https://zoom.us/oauth/authorize',
    tokenUrl: 'https://zoom.us/oauth/token',
    userinfoUrl: 'https://api.zoom.us/v2/users/me',
    scopes: 'user:read:user',
    tokenAuth: 'basic',
    async profile(http, token, p) {
      const u = (await http(p.userinfoUrl, { headers: { authorization: `Bearer ${token}` } })) as Record<
        string,
        unknown
      >;
      const email = str(u.email)?.toLowerCase() ?? null;
      return {
        id: String(u.id),
        email,
        emailVerified: Boolean(email) && (u.verified === 1 || u.verified === true),
        name: str(u.display_name) ?? ([str(u.first_name), str(u.last_name)].filter(Boolean).join(' ') || undefined),
        avatarUrl: str(u.pic_url),
        raw: { account_id: u.account_id },
      };
    },
  },
};

/** The definition for an enabled provider (built-in or a custom OpenID Connect one). */
export function providerDef(name: string, conf: OAuthProviderConfig): ProviderDef | undefined {
  if (conf.custom) {
    return { label: conf.custom.name, pkce: true, scopes: conf.custom.scopes, issuer: (c) => c.issuer! };
  }
  return PROVIDERS[name];
}

export const isOidc = (def: ProviderDef) => !def.profile && !def.profileFromToken && !def.oauth1;

// ------------------------------------------------------------------ OpenID Connect

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

/** Signature algorithms accepted on ID tokens: asymmetric only (no "none", no HMAC confusion). */
const ID_TOKEN_ALGS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];
const DISCOVERY_TTL_MS = 3_600_000;

export class Oidc {
  private docs = new Map<string, { doc: Discovery; at: number }>();
  private keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
  private appleSecrets = new Map<string, { secret: string; at: number }>();

  constructor(private http: Http) {}

  /** The provider's discovery document (cached for an hour). */
  async discover(issuer: string): Promise<Discovery> {
    const hit = this.docs.get(issuer);
    if (hit && Date.now() - hit.at < DISCOVERY_TTL_MS) return hit.doc;
    const doc = (await this.http(`${issuer}/.well-known/openid-configuration`)) as Discovery;
    // The document must describe the issuer it was fetched for (Microsoft's multi-tenant one is a template).
    if (doc.issuer !== issuer && !doc.issuer?.includes('{tenantid}')) {
      throw new ApiError(502, `OpenID discovery for ${issuer} names a different issuer`, 'oauth_failed');
    }
    for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
      if (typeof doc[k] !== 'string' || !/^https?:\/\//.test(doc[k])) {
        throw new ApiError(502, `OpenID discovery for ${issuer} has no ${k}`, 'oauth_failed');
      }
    }
    this.docs.set(issuer, { doc, at: Date.now() });
    return doc;
  }

  /**
   * Verify an ID token: signature against the provider's published keys, issuer,
   * audience (our client id), expiry and, when expected, the nonce.
   */
  async verify(
    def: ProviderDef,
    conf: OAuthProviderConfig,
    idToken: string,
    opts: { audiences: string[]; nonce?: (claim: unknown) => boolean },
  ): Promise<JWTPayload> {
    const issuer = def.issuer!(conf);
    const doc = await this.discover(issuer);
    let keys = this.keySets.get(doc.jwks_uri);
    if (!keys) {
      keys = createRemoteJWKSet(new URL(doc.jwks_uri), { timeoutDuration: 10_000 });
      this.keySets.set(doc.jwks_uri, keys);
    }
    let claims: JWTPayload;
    try {
      ({ payload: claims } = await jwtVerify(idToken, keys, {
        audience: opts.audiences,
        algorithms: ID_TOKEN_ALGS,
        clockTolerance: 60,
        requiredClaims: ['sub', 'iss', 'exp', 'iat'],
      }));
    } catch (e) {
      throw new ApiError(400, `Invalid ID token: ${(e as Error).message}`, 'bad_id_token');
    }
    const issOk = def.issuerMatches ? def.issuerMatches(String(claims.iss), claims, conf) : claims.iss === issuer;
    if (!issOk) throw new ApiError(400, 'Invalid ID token: unexpected issuer', 'bad_id_token');
    // With several audiences, the token must have been issued to us (OIDC Core 3.1.3.7).
    if (Array.isArray(claims.aud) && claims.aud.length > 1 && !opts.audiences.includes(String(claims.azp))) {
      throw new ApiError(400, 'Invalid ID token: issued to another party', 'bad_id_token');
    }
    if (opts.nonce && !opts.nonce(claims.nonce)) {
      throw new ApiError(400, 'Invalid ID token: nonce mismatch', 'bad_id_token');
    }
    return claims;
  }

  /**
   * Apple's client secret is a short-lived JWT signed with your Sign in with Apple
   * key. It's generated (and renewed) automatically.
   */
  async clientSecret(conf: OAuthProviderConfig): Promise<string | undefined> {
    if (!conf.appleKey) return conf.secret;
    const hit = this.appleSecrets.get(conf.clientId);
    if (hit && Date.now() - hit.at < 30 * 60_000) return hit.secret;
    const key = await importPKCS8(conf.appleKey.privateKey, 'ES256');
    const secret = await new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: conf.appleKey.keyId })
      .setIssuer(conf.appleKey.teamId)
      .setSubject(conf.clientId)
      .setAudience('https://appleid.apple.com')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(key);
    this.appleSecrets.set(conf.clientId, { secret, at: Date.now() });
    return secret;
  }
}

export function profileFromClaims(def: ProviderDef, conf: OAuthProviderConfig, claims: JWTPayload): Profile {
  return def.fromClaims ? def.fromClaims(claims, conf) : standardProfile(claims);
}
