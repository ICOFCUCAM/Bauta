import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDERS } from '../../src/auth/providers.js';
import { loadConfig } from '../../src/config.js';

const azure = PROVIDERS.azure;
const conf = (tenant: string) => ({ clientId: 'x', extraClientIds: [], tenant });
const T1 = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const MSA = '9188040d-6c67-4c5b-b112-36a304b66dad';

test("Microsoft multi-tenant: the issuer must name the token's own tenant", () => {
  const ok = (iss: string, tid: string, tenant = 'common') => azure.issuerMatches!(iss, { tid }, conf(tenant));
  assert.equal(ok(`https://login.microsoftonline.com/${T1}/v2.0`, T1), true);
  assert.equal(ok(`https://login.microsoftonline.com/${T1}/v2.0`, MSA), false, 'tid and issuer disagree');
  assert.equal(ok('https://login.microsoftonline.com/{tenantid}/v2.0', '{tenantid}'), false);
  assert.equal(ok(`https://evil.example/${T1}/v2.0`, T1), false);
  // "consumers" accepts personal accounts only.
  assert.equal(ok(`https://login.microsoftonline.com/${T1}/v2.0`, T1, 'consumers'), false);
  assert.equal(ok(`https://login.microsoftonline.com/${MSA}/v2.0`, MSA, 'consumers'), true);
  // A single-tenant app accepts only its own tenant.
  assert.equal(ok(`https://login.microsoftonline.com/${T1}/v2.0`, T1, T1), true);
  assert.equal(ok(`https://login.microsoftonline.com/${MSA}/v2.0`, MSA, T1), false);
});

test('Microsoft: the email is trusted only with xms_edov or for personal accounts (nOAuth)', () => {
  const p = (claims: Record<string, unknown>) => azure.fromClaims!({ sub: 's', ...claims }, conf('common'));
  assert.equal(p({ email: 'a@contoso.com', tid: T1 }).emailVerified, false);
  assert.equal(p({ email: 'a@contoso.com', tid: T1, email_verified: true }).emailVerified, false);
  assert.equal(p({ email: 'a@contoso.com', tid: T1, xms_edov: true }).emailVerified, true);
  assert.equal(p({ email: 'a@outlook.com', tid: MSA }).emailVerified, true);
  assert.equal(p({ tid: MSA }).emailVerified, false, 'no email, nothing to verify');
});

test('provider configuration is validated', () => {
  assert.throws(() => loadConfig({ AUTH_GITLAB_CLIENT_ID: 'x' }), /AUTH_GITLAB_SECRET/);
  assert.throws(() => loadConfig({ AUTH_APPLE_CLIENT_ID: 'x' }), /Apple sign-in needs/);
  assert.throws(
    () => loadConfig({ AUTH_APPLE_CLIENT_ID: 'x', AUTH_APPLE_PRIVATE_KEY: 'not a key' }),
    /AUTH_APPLE_PRIVATE_KEY/,
  );
  assert.throws(() => loadConfig({ AUTH_OIDC_PROVIDERS: 'google' }), /built-in/);
  assert.throws(() => loadConfig({ AUTH_OIDC_PROVIDERS: 'okta' }), /AUTH_OIDC_OKTA_ISSUER/);
  const c = loadConfig({
    AUTH_OIDC_PROVIDERS: 'okta',
    AUTH_OIDC_OKTA_ISSUER: 'https://acme.okta.com/',
    AUTH_OIDC_OKTA_CLIENT_ID: 'id',
    AUTH_AZURE_CLIENT_ID: 'a',
    AUTH_AZURE_SECRET: 'b',
  });
  assert.equal(c.auth.oauth.okta.issuer, 'https://acme.okta.com');
  assert.equal(c.auth.oauth.okta.custom?.scopes, 'openid email profile');
  assert.equal(c.auth.oauth.azure.tenant, 'common');
});
