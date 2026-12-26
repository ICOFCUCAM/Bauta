import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { SignedXml } from 'xml-crypto';
import { loadConfig } from '../../src/config.js';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

// SAML single sign-on for Studio members (M6.15), against a fake identity provider.

let s: Server;
let service: string;
let idp = { key: '', cert: '' };
let attacker = { key: '', cert: '' };
const IDP = 'https://idp.corp.example/saml';

function makeCert(dir: string, name: string) {
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, `${name}.key`)].concat([
      '-out',
      join(dir, `${name}.crt`),
      '-days',
      '2',
      '-subj',
      `/CN=${name}`,
    ]),
    { stdio: 'ignore' },
  );
  return { key: readFileSync(join(dir, `${name}.key`), 'utf8'), cert: readFileSync(join(dir, `${name}.crt`), 'utf8') };
}

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bauta-member-saml-'));
  try {
    idp = makeCert(dir, 'idp');
    attacker = makeCert(dir, 'attacker');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  s = await freshServer('bauta_test_member_saml');
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

const call = (method: string, url: string, key?: string, payload?: object) =>
  s.app.inject({
    method: method as 'GET',
    url,
    payload,
    headers: key ? { apikey: key, authorization: `Bearer ${key}` } : {},
    remoteAddress: newIp(),
  });
const json = (r: { body: string }) => JSON.parse(r.body);
const body = (pem: string) => pem.replace(/-----[A-Z ]+-----|\s/g, '');

const metadata = () => `<?xml version="1.0"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${IDP}">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing">
      <ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>${body(idp.cert)}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>
    </md:KeyDescriptor>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.corp.example/sso"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;

/** The identity provider's signed answer. */
function samlResponse(o: {
  inResponseTo: string;
  nameId: string;
  email?: string;
  signWith?: { key: string; cert: string };
  audience?: string;
}) {
  const sp = `${s.ctx.cfg.auth.externalUrl}/admin/v1/session/saml/metadata`;
  const acs = `${s.ctx.cfg.auth.externalUrl}/admin/v1/session/saml/acs`;
  const now = new Date();
  const later = new Date(now.getTime() + 5 * 60_000).toISOString();
  const issued = now.toISOString();
  const attrs = o.email
    ? `<saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>${o.email}</saml:AttributeValue></saml:Attribute><saml:Attribute Name="displayName"><saml:AttributeValue>Grace Hopper</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>`
    : '';
  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_a${randomUUID()}" Version="2.0" IssueInstant="${issued}"><saml:Issuer>${IDP}</saml:Issuer><saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${o.nameId}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${o.inResponseTo}" NotOnOrAfter="${later}" Recipient="${acs}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${issued}" NotOnOrAfter="${later}"><saml:AudienceRestriction><saml:Audience>${o.audience ?? sp}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${issued}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>${attrs}</saml:Assertion>`;
  const signer = o.signWith ?? idp;
  const sig = new SignedXml({
    privateKey: signer.key,
    publicCert: signer.cert,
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
  const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${randomUUID()}" Version="2.0" IssueInstant="${issued}" Destination="${acs}" InResponseTo="${o.inResponseTo}"><saml:Issuer>${IDP}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${sig.getSignedXml()}</samlp:Response>`;
  return Buffer.from(response).toString('base64');
}

/** Start a sign-in; returns the request id the identity provider must answer. */
async function start() {
  const r = await call('GET', '/admin/v1/session/sso');
  assert.equal(r.statusCode, 302, r.body);
  const to = new URL(String(r.headers.location));
  assert.equal(to.origin + to.pathname, 'https://idp.corp.example/sso');
  const request = inflateRawSync(Buffer.from(to.searchParams.get('SAMLRequest')!, 'base64')).toString();
  assert.match(request, /AssertionConsumerServiceURL="[^"]+\/admin\/v1\/session\/saml\/acs"/);
  return /\bID="([^"]+)"/.exec(request)![1];
}

/** Post a response to the assertion consumer; returns where the browser lands in Studio. */
async function post(SAMLResponse: string) {
  const r = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/session/saml/acs',
    remoteAddress: newIp(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ SAMLResponse }).toString(),
  });
  assert.equal(r.statusCode, 303, r.body);
  return decodeURIComponent(new URL(String(r.headers.location)).hash);
}

test('config: SAML needs named email domains and can not be set with an OpenID issuer', () => {
  const base = { BAUTA_JWT_SECRET: 'x'.repeat(40), ADMIN_SSO_SAML_METADATA: metadata() };
  assert.throws(() => loadConfig({ ...base }), /ADMIN_SSO_DOMAINS/);
  assert.throws(() => loadConfig({ ...base, ADMIN_SSO_DOMAINS: '*' }), /ADMIN_SSO_DOMAINS/);
  assert.throws(
    () => loadConfig({ ...base, ADMIN_SSO_DOMAINS: 'corp.example', ADMIN_SSO_ISSUER: 'https://login.example' }),
    /not both/,
  );
  assert.throws(
    () => loadConfig({ ...base, ADMIN_SSO_DOMAINS: 'corp.example', ADMIN_SSO_SAML_METADATA: '<md:EntityDescriptor/>' }),
    /ADMIN_SSO_SAML_METADATA/,
  );
  assert.throws(
    () => loadConfig({ ...base, ADMIN_SSO_DOMAINS: 'corp.example', ADMIN_SSO_DEFAULT_ROLE: 'owner' }),
    /never owner/,
  );
  const ok = loadConfig({ ...base, ADMIN_SSO_DOMAINS: 'corp.example' });
  assert.equal(ok.adminSso?.issuer, IDP);
});

test('members: SAML single sign-on, limited to the company domain; forged, replayed and unsolicited responses refused', async () => {
  s.ctx.cfg.adminSso = {
    issuer: IDP,
    samlMetadata: metadata(),
    clientId: '',
    secret: '',
    domains: ['corp.example'],
    defaultRole: 'read_only',
    label: 'Sign in with Okta',
  };
  try {
    // BautaBase's metadata for the identity provider, and the settings check.
    const md = await call('GET', '/admin/v1/session/saml/metadata');
    assert.equal(md.statusCode, 200);
    assert.match(md.body, /AssertionConsumerService[^>]+\/admin\/v1\/session\/saml\/acs/);
    const checked = json(await call('POST', '/admin/v1/settings/test-sso', service, {}));
    assert.equal(checked.ok, true);
    assert.equal(checked.entity_id, IDP);
    assert.equal(checked.certificates, 1);
    const bad = json(await call('POST', '/admin/v1/settings/test-sso', service, { saml_metadata: '<x/>' }));
    assert.equal(bad.ok, false);

    // A new person from the company joins with the default role.
    const id = await start();
    const landed = await post(samlResponse({ inResponseTo: id, nameId: 'u-1001', email: 'Grace@corp.example' }));
    assert.match(landed, /^#\/sso\?code=/);
    const ex = await call('POST', '/admin/v1/session/sso/exchange', undefined, { code: landed.split('code=')[1] });
    assert.equal(ex.statusCode, 200, ex.body);
    const me = json(await call('GET', '/admin/v1/me', json(ex).access_token));
    assert.equal(me.member.email, 'grace@corp.example');
    assert.equal(me.member.role, 'read_only');
    const audited = await s.ctx.db.query(
      `SELECT 1 FROM bauta.audit_log WHERE action = 'member.join' AND detail->>'protocol' = 'saml'`,
    );
    assert.equal(audited.rowCount, 1);

    // Signing in again finds the same member by the provider's subject.
    const again = await post(
      samlResponse({ inResponseTo: await start(), nameId: 'u-1001', email: 'grace@corp.example' }),
    );
    assert.match(again, /^#\/sso\?code=/);
    const count = await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.admin_members WHERE email = $1`, [
      'grace@corp.example',
    ]);
    assert.equal(count.rows[0].n, 1);

    // The same response twice: the request was answered already.
    const id2 = await start();
    const once = samlResponse({ inResponseTo: id2, nameId: 'u-1002', email: 'lin@corp.example' });
    assert.match(await post(once), /^#\/sso\?code=/);
    assert.match(await post(once), /^#\/signin\?error=/);

    // Unsolicited (no request of ours), another domain, a forged signature, the wrong audience. Why a
    // response failed goes to Sentinel, not to the browser.
    assert.match(
      await post(samlResponse({ inResponseTo: '_never-asked', nameId: 'u-3', email: 'x@corp.example' })),
      /^#\/signin\?error=/,
    );
    assert.match(
      await post(samlResponse({ inResponseTo: await start(), nameId: 'u-4', email: 'eve@evil.example' })),
      /#\/signin\?error=evil\.example is not a domain/,
    );
    assert.match(
      await post(
        samlResponse({ inResponseTo: await start(), nameId: 'u-5', email: 'mal@corp.example', signWith: attacker }),
      ),
      /^#\/signin\?error=Single sign-on failed/,
    );
    assert.match(
      await post(
        samlResponse({
          inResponseTo: await start(),
          nameId: 'u-6',
          email: 'aud@corp.example',
          audience: `${s.ctx.cfg.auth.externalUrl}/auth/v1/sso/saml/metadata`,
        }),
      ),
      /^#\/signin\?error=Single sign-on failed/,
    );
    // An end-user sign-in response can't be used for Studio: no request of Studio's matches it.
    const rejected = await s.ctx.db.query(
      `SELECT count(*)::int AS n FROM bauta.admin_members WHERE email IN ('x@corp.example', 'mal@corp.example', 'aud@corp.example')`,
    );
    assert.equal(rejected.rows[0].n, 0);

    // No email attribute and a NameID that is not an address: refused.
    assert.match(
      await post(samlResponse({ inResponseTo: await start(), nameId: 'opaque-77' })),
      /#\/signin\?error=.*no email/,
    );
  } finally {
    s.ctx.cfg.adminSso = null;
  }
});
