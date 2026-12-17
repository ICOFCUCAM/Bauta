import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { SignedXml } from 'xml-crypto';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let anon: string;
let service: string;
let key = '';
let cert = '';
let otherKey = '';
const IDP = 'https://idp.example/metadata';

function makeCert(dir: string, name: string) {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(dir, `${name}.key`),
      '-out',
      join(dir, `${name}.crt`),
      '-days',
      '2',
      '-subj',
      `/CN=${name}`,
    ],
    { stdio: 'ignore' },
  );
  return { key: readFileSync(join(dir, `${name}.key`), 'utf8'), cert: readFileSync(join(dir, `${name}.crt`), 'utf8') };
}

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bauta-saml-'));
  try {
    ({ key, cert } = makeCert(dir, 'idp'));
    otherKey = makeCert(dir, 'attacker').key;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  s = await freshServer('bauta_test_sso', { AUTH_SAML_ENABLED: 'true' });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  delete process.env.AUTH_SAML_ENABLED;
});

const req = (method: string, url: string, payload?: object, admin = false) =>
  s.app.inject({
    method: method as 'GET',
    url,
    payload,
    remoteAddress: newIp(),
    headers: { apikey: admin ? service : anon, ...(admin && { authorization: `Bearer ${service}` }) },
  });

const certBody = () => cert.replace(/-----[A-Z ]+-----|\s/g, '');
const metadata = (entityId = IDP) => `<?xml version="1.0"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${entityId}">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing">
      <ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>${certBody()}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>
    </md:KeyDescriptor>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example/sso"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;

/** The identity provider's signed answer to an authentication request. */
function samlResponse(o: { inResponseTo: string; nameId: string; name?: string; signWith?: string; tamper?: string }) {
  const sp = `${s.ctx.cfg.auth.externalUrl}/auth/v1/sso/saml/metadata`;
  const acs = `${s.ctx.cfg.auth.externalUrl}/auth/v1/sso/saml/acs`;
  const now = new Date();
  const later = new Date(now.getTime() + 5 * 60_000).toISOString();
  const issued = now.toISOString();
  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_a${randomUUID()}" Version="2.0" IssueInstant="${issued}"><saml:Issuer>${IDP}</saml:Issuer><saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${o.nameId}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${o.inResponseTo}" NotOnOrAfter="${later}" Recipient="${acs}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${issued}" NotOnOrAfter="${later}"><saml:AudienceRestriction><saml:Audience>${sp}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${issued}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement><saml:AttributeStatement><saml:Attribute Name="displayName"><saml:AttributeValue>${o.name ?? 'Ada Lovelace'}</saml:AttributeValue></saml:Attribute></saml:AttributeStatement></saml:Assertion>`;
  const sig = new SignedXml({
    privateKey: o.signWith ?? key,
    publicCert: cert,
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
  });
  sig.addReference({
    xpath: "//*[local-name(.)='Assertion']",
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
    transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'],
  });
  sig.computeSignature(assertion, {
    location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: 'after' },
  });
  let signed = sig.getSignedXml();
  if (o.tamper) signed = signed.replace(o.nameId, o.tamper);
  const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${randomUUID()}" Version="2.0" IssueInstant="${issued}" Destination="${acs}" InResponseTo="${o.inResponseTo}"><saml:Issuer>${IDP}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${signed}</samlp:Response>`;
  return Buffer.from(response).toString('base64');
}

const post = async (SAMLResponse: string) => {
  const r = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/sso/saml/acs',
    remoteAddress: newIp(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ SAMLResponse, RelayState: 'x' }).toString(),
  });
  return r;
};

/** Start a sign-in and return the request id the identity provider must answer. */
async function start(body: object) {
  const r = await req('POST', '/auth/v1/sso', body);
  assert.equal(r.statusCode, 200, r.body);
  const url = new URL(r.json().url);
  assert.equal(url.origin + url.pathname, 'https://idp.example/sso');
  const request = inflateRawSync(Buffer.from(url.searchParams.get('SAMLRequest')!, 'base64')).toString();
  return /\bID="([^"]+)"/.exec(request)![1];
}

test('SAML SSO: register an IdP by metadata, sign in by email domain with PKCE, refuse replays, forgeries and foreign domains', async () => {
  const sp = await req('GET', '/auth/v1/sso/saml/metadata');
  assert.equal(sp.statusCode, 200);
  assert.match(sp.body, /AssertionConsumerService[^>]+\/auth\/v1\/sso\/saml\/acs/);

  const created = await req(
    'POST',
    '/auth/v1/admin/sso/providers',
    {
      type: 'saml',
      name: 'Corp Okta',
      metadata_xml: metadata(),
      domains: ['corp.example'],
      attribute_mapping: { keys: { name: { name: 'displayName' } } },
    },
    true,
  );
  assert.equal(created.statusCode, 201, created.body);
  const provider = created.json();
  assert.equal(provider.saml.entity_id, IDP);
  assert.deepEqual(provider.domains, [{ domain: 'corp.example' }]);
  assert.equal((await req('GET', '/auth/v1/admin/sso/providers', undefined, true)).json().items.length, 1);
  // A domain belongs to one provider; a DOCTYPE is refused outright.
  const dup = await req(
    'POST',
    '/auth/v1/admin/sso/providers',
    { metadata_xml: metadata('https://other.example'), domains: ['corp.example'] },
    true,
  );
  assert.equal(dup.json().code, 'sso_domain_already_exists');
  const xxe = await req(
    'POST',
    '/auth/v1/admin/sso/providers',
    {
      metadata_xml: metadata('https://x.example').replace(
        '<md:EntityDescriptor',
        '<!DOCTYPE md:EntityDescriptor>\n<md:EntityDescriptor',
      ),
    },
    true,
  );
  assert.equal(xxe.statusCode, 400, xxe.body);
  assert.equal(xxe.json().code, 'saml_metadata_invalid');
  // Only the service key manages providers.
  assert.equal((await req('GET', '/auth/v1/admin/sso/providers')).statusCode, 403);

  assert.equal((await req('POST', '/auth/v1/sso', { domain: 'nobody.example' })).json().code, 'sso_provider_not_found');

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const site = s.ctx.cfg.auth.siteUrl.replace(/\/$/, '');
  const id = await start({
    domain: 'ada@corp.example',
    redirect_to: `${site}/after`,
    code_challenge: challenge,
    code_challenge_method: 's256',
  });
  const good = samlResponse({ inResponseTo: id, nameId: 'ada@corp.example' });
  const back = await post(good);
  assert.equal(back.statusCode, 303, back.body);
  const to = new URL(back.headers.location as string);
  assert.equal(to.pathname, '/after');
  const session = await req('POST', '/auth/v1/token?grant_type=pkce', {
    auth_code: to.searchParams.get('code'),
    code_verifier: verifier,
  });
  assert.equal(session.statusCode, 200, session.body);
  const user = session.json().user;
  assert.equal(user.email, 'ada@corp.example');
  assert.ok(user.email_confirmed_at, 'an address in the provider’s own domain is trusted');
  assert.equal(user.user_metadata.full_name, 'Ada Lovelace');

  // The same response again: its request was used and its assertion was seen.
  assert.equal((await post(good)).statusCode, 400);

  // Changing the signed assertion breaks the signature; another key's signature isn't trusted.
  const id2 = await start({ provider_id: provider.id });
  assert.equal(
    (await post(samlResponse({ inResponseTo: id2, nameId: 'ada@corp.example', tamper: 'boss@corp.example' })))
      .statusCode,
    400,
  );
  const id3 = await start({ provider_id: provider.id });
  assert.equal(
    (await post(samlResponse({ inResponseTo: id3, nameId: 'ada@corp.example', signWith: otherKey }))).statusCode,
    400,
  );
  // An unsolicited response (no request of ours) is refused.
  assert.equal((await post(samlResponse({ inResponseTo: '_nope', nameId: 'ada@corp.example' }))).statusCode, 400);

  // An address outside the provider's domains isn't trusted: the account gets no email.
  const id4 = await start({ provider_id: provider.id, redirect_to: `${site}/after` });
  const implicit = await post(samlResponse({ inResponseTo: id4, nameId: 'someone@gmail.com' }));
  assert.equal(implicit.statusCode, 303, implicit.body);
  const fragment = new URLSearchParams(new URL(implicit.headers.location as string).hash.slice(1));
  const who = await s.app.inject({
    method: 'GET',
    url: '/auth/v1/user',
    headers: { apikey: anon, authorization: `Bearer ${fragment.get('access_token')}` },
  });
  assert.equal(who.json().email, null);
  assert.notEqual(who.json().id, user.id);

  // A disabled provider can't start sign-ins; deleting it removes its domains.
  await req('PUT', `/auth/v1/admin/sso/providers/${provider.id}`, { disabled: true }, true);
  assert.equal((await req('POST', '/auth/v1/sso', { domain: 'corp.example' })).statusCode, 404);
  assert.equal((await req('DELETE', `/auth/v1/admin/sso/providers/${provider.id}`, undefined, true)).statusCode, 200);
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM auth.sso_domains`)).rows[0].n, 0);
});
