import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createSign, publicEncrypt, randomBytes, randomUUID, constants } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { SignedXml } from 'xml-crypto';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

// SAML Single Logout (both directions) and encrypted assertions (M6.15).

let s: Server;
let anon: string;
let service: string;
let idp = { key: '', cert: '' };
let sp = { key: '', cert: '' };
let other = { key: '', cert: '' };
const IDP = 'https://idp.example/metadata';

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
  const dir = mkdtempSync(join(tmpdir(), 'bauta-slo-'));
  try {
    idp = makeCert(dir, 'idp');
    sp = makeCert(dir, 'sp');
    other = makeCert(dir, 'other');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  s = await freshServer('bauta_test_saml_slo', {
    AUTH_SAML_ENABLED: 'true',
    AUTH_SAML_SP_PRIVATE_KEY: sp.key,
    AUTH_SAML_SP_CERTIFICATE: sp.cert,
  });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  delete process.env.AUTH_SAML_ENABLED;
  delete process.env.AUTH_SAML_SP_PRIVATE_KEY;
  delete process.env.AUTH_SAML_SP_CERTIFICATE;
});

const req = (method: string, url: string, payload?: object, token?: string) =>
  s.app.inject({
    method: method as 'GET',
    url,
    payload,
    remoteAddress: newIp(),
    headers: {
      apikey: token === service ? service : anon,
      ...(token && { authorization: `Bearer ${token}` }),
    },
  });

const body = (pem: string) => pem.replace(/-----[A-Z ]+-----|\s/g, '');
const metadata = () => `<?xml version="1.0"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${IDP}">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing">
      <ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>${body(idp.cert)}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>
    </md:KeyDescriptor>
    <md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example/slo"/>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example/sso"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;

/** XML Encryption of the signed assertion to BautaBase's certificate: AES-256-GCM, key by RSA-OAEP. */
function encrypt(assertion: string, cert: string) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([iv, c.update(assertion, 'utf8'), c.final(), c.getAuthTag()]);
  const wrapped = publicEncrypt({ key: cert, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
  return `<saml:EncryptedAssertion><xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#" Type="http://www.w3.org/2001/04/xmlenc#Element"><xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"/><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><xenc:EncryptedKey><xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p"><ds:DigestMethod Algorithm="http://www.w3.org/2000/09/xmldsig#sha256"/></xenc:EncryptionMethod><xenc:CipherData><xenc:CipherValue>${wrapped.toString('base64')}</xenc:CipherValue></xenc:CipherData></xenc:EncryptedKey></ds:KeyInfo><xenc:CipherData><xenc:CipherValue>${data.toString('base64')}</xenc:CipherValue></xenc:CipherData></xenc:EncryptedData></saml:EncryptedAssertion>`;
}

function samlResponse(o: { inResponseTo: string; nameId: string; encryptTo?: string }) {
  const spId = `${s.ctx.cfg.auth.externalUrl}/auth/v1/sso/saml/metadata`;
  const acs = `${s.ctx.cfg.auth.externalUrl}/auth/v1/sso/saml/acs`;
  const now = new Date();
  const later = new Date(now.getTime() + 5 * 60_000).toISOString();
  const issued = now.toISOString();
  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_a${randomUUID()}" Version="2.0" IssueInstant="${issued}"><saml:Issuer>${IDP}</saml:Issuer><saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${o.nameId}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${o.inResponseTo}" NotOnOrAfter="${later}" Recipient="${acs}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${issued}" NotOnOrAfter="${later}"><saml:AudienceRestriction><saml:Audience>${spId}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${issued}" SessionIndex="_s42"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement></saml:Assertion>`;
  const sig = new SignedXml({
    privateKey: idp.key,
    publicCert: idp.cert,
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
  const signed = sig.getSignedXml();
  const inner = o.encryptTo ? encrypt(signed, o.encryptTo) : signed;
  const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${randomUUID()}" Version="2.0" IssueInstant="${issued}" Destination="${acs}" InResponseTo="${o.inResponseTo}"><saml:Issuer>${IDP}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${inner}</samlp:Response>`;
  return Buffer.from(response).toString('base64');
}

const acs = (SAMLResponse: string) =>
  s.app.inject({
    method: 'POST',
    url: '/auth/v1/sso/saml/acs',
    remoteAddress: newIp(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ SAMLResponse }).toString(),
  });

const inflate = (b64: string) => inflateRawSync(Buffer.from(b64, 'base64')).toString();

async function start(providerId: string) {
  const r = await req('POST', '/auth/v1/sso', { provider_id: providerId });
  assert.equal(r.statusCode, 200, r.body);
  return /\bID="([^"]+)"/.exec(inflate(new URL(r.json().url).searchParams.get('SAMLRequest')!))![1];
}

/** Sign in through the identity provider; returns the session from the URL fragment. */
async function signIn(providerId: string, nameId: string, encryptTo?: string) {
  const r = await acs(samlResponse({ inResponseTo: await start(providerId), nameId, encryptTo }));
  assert.equal(r.statusCode, 303, r.body);
  const f = new URLSearchParams(new URL(r.headers.location as string).hash.slice(1));
  return { access: f.get('access_token')!, refresh: f.get('refresh_token')! };
}

const refresh = (token: string) => req('POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: token });

/** A message in the HTTP-Redirect binding, signed as the binding says (over the query string). */
function redirectQuery(kind: 'SAMLRequest' | 'SAMLResponse', xml: string, key: string | null, relay?: string) {
  let q = `${kind}=${encodeURIComponent(deflateRawSync(xml).toString('base64'))}`;
  if (relay) q += `&RelayState=${encodeURIComponent(relay)}`;
  if (!key) return q;
  q += `&SigAlg=${encodeURIComponent('http://www.w3.org/2001/04/xmldsig-more#rsa-sha256')}`;
  const signature = createSign('RSA-SHA256').update(q).sign(key, 'base64');
  return `${q}&Signature=${encodeURIComponent(signature)}`;
}

const slo = (query: string) =>
  s.app.inject({ method: 'GET', url: `/auth/v1/sso/saml/slo?${query}`, remoteAddress: newIp() });

const logoutRequest = (nameId: string) => {
  const now = new Date();
  return `<samlp:LogoutRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_l${randomUUID()}" Version="2.0" IssueInstant="${now.toISOString()}" NotOnOrAfter="${new Date(now.getTime() + 300_000).toISOString()}" Destination="${s.ctx.cfg.auth.externalUrl}/auth/v1/sso/saml/slo"><saml:Issuer>${IDP}</saml:Issuer><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${nameId}</saml:NameID><samlp:SessionIndex>_s42</samlp:SessionIndex></samlp:LogoutRequest>`;
};

test('SAML: BautaBase’s metadata offers encryption and logout; encrypted assertions are decrypted and can be required', async () => {
  const meta = await req('GET', '/auth/v1/sso/saml/metadata');
  assert.match(meta.body, /SingleLogoutService[^>]+\/auth\/v1\/sso\/saml\/slo/);
  assert.match(meta.body, /KeyDescriptor use="encryption"/);
  assert.ok(meta.body.includes(body(sp.cert)), 'BautaBase’s certificate is published for encryption');

  const created = await req(
    'POST',
    '/auth/v1/admin/sso/providers',
    { type: 'saml', name: 'Corp', metadata_xml: metadata(), domains: ['corp.example'] },
    service,
  );
  assert.equal(created.statusCode, 201, created.body);
  const provider = created.json();
  assert.equal(provider.saml.slo_url, 'https://idp.example/slo');
  assert.equal(provider.saml.want_encrypted_assertions, false);
  assert.equal(provider.sp.encryption, true);

  // Encrypted to BautaBase: decrypted, then its signature checked.
  await signIn(provider.id, 'enc@corp.example', sp.cert);
  // Encrypted to someone else's key: refused.
  const wrongKey = await acs(
    samlResponse({ inResponseTo: await start(provider.id), nameId: 'enc@corp.example', encryptTo: other.cert }),
  );
  assert.equal(wrongKey.statusCode, 400, wrongKey.body);

  // Required: a readable assertion is refused, an encrypted one still works.
  const up = await req(
    'PUT',
    `/auth/v1/admin/sso/providers/${provider.id}`,
    { want_encrypted_assertions: true },
    service,
  );
  assert.equal(up.statusCode, 200, up.body);
  assert.equal(up.json().saml.want_encrypted_assertions, true);
  const plain = await acs(samlResponse({ inResponseTo: await start(provider.id), nameId: 'enc@corp.example' }));
  assert.equal(plain.statusCode, 400);
  assert.equal(plain.json().code, 'saml_assertion_not_encrypted');
  await signIn(provider.id, 'enc@corp.example', sp.cert);
  await req('PUT', `/auth/v1/admin/sso/providers/${provider.id}`, { want_encrypted_assertions: false }, service);
  await req('DELETE', `/auth/v1/admin/sso/providers/${provider.id}`, undefined, service);
});

test('SAML Single Logout: the identity provider signs a user out of BautaBase, and BautaBase signs them out of it', async () => {
  const provider = (
    await req('POST', '/auth/v1/admin/sso/providers', { metadata_xml: metadata(), domains: ['corp.example'] }, service)
  ).json();

  // IdP-initiated: a signed LogoutRequest ends every BautaBase session of that user, and BautaBase answers.
  const a1 = await signIn(provider.id, 'ada@corp.example');
  const a2 = await signIn(provider.id, 'ada@corp.example');
  const bob = await signIn(provider.id, 'bob@corp.example');
  const unsigned = await slo(redirectQuery('SAMLRequest', logoutRequest('ada@corp.example'), null));
  assert.equal(unsigned.statusCode, 400, 'an unsigned LogoutRequest is refused');
  const forged = await slo(redirectQuery('SAMLRequest', logoutRequest('ada@corp.example'), other.key));
  assert.equal(forged.statusCode, 400, 'a LogoutRequest signed by another key is refused');
  assert.equal((await refresh(a1.refresh)).statusCode, 200, 'refused requests end nothing');

  const out = await slo(redirectQuery('SAMLRequest', logoutRequest('ada@corp.example'), idp.key, 'back'));
  assert.equal(out.statusCode, 303, out.body);
  const answer = new URL(out.headers.location as string);
  assert.equal(answer.origin + answer.pathname, 'https://idp.example/slo');
  assert.equal(answer.searchParams.get('RelayState'), 'back');
  assert.ok(answer.searchParams.get('Signature'), 'BautaBase signs its LogoutResponse with its own key');
  assert.match(inflate(answer.searchParams.get('SAMLResponse')!), /LogoutResponse[\s\S]+status:Success/);
  const a1r = await refresh(a1.refresh);
  assert.notEqual(a1r.statusCode, 200, a1r.body);
  assert.notEqual((await refresh(a2.refresh)).statusCode, 200);
  assert.equal((await refresh(bob.refresh)).statusCode, 200, 'other users stay signed in');
  const audited = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM bauta.audit_log WHERE action = 'auth.sso.logout'`,
  );
  assert.equal(audited.rows[0].n, 1);

  // SP-initiated: the user signs out of BautaBase (sessions end now) and is sent to the IdP.
  const c = await signIn(provider.id, 'cy@corp.example');
  assert.equal((await req('POST', '/auth/v1/sso/saml/logout', {})).statusCode, 401, 'needs a signed-in user');
  const site = s.ctx.cfg.auth.siteUrl.replace(/\/$/, '');
  const go = await req('POST', '/auth/v1/sso/saml/logout', { redirect_to: `${site}/bye` }, c.access);
  assert.equal(go.statusCode, 200, go.body);
  const url = new URL(go.json().url);
  assert.equal(url.origin + url.pathname, 'https://idp.example/slo');
  assert.ok(url.searchParams.get('Signature'), 'BautaBase signs its LogoutRequest');
  const sent = inflate(url.searchParams.get('SAMLRequest')!);
  assert.match(sent, /cy@corp\.example/);
  assert.match(sent, /_s42/);
  assert.notEqual((await refresh(c.refresh)).statusCode, 200, 'BautaBase’s sessions end before the IdP answers');
  const requestId = /\bID="([^"]+)"/.exec(sent)![1];

  // A logout request is never taken as a pending sign-in.
  const asLogin = await acs(samlResponse({ inResponseTo: requestId, nameId: 'cy@corp.example' }));
  assert.equal(asLogin.statusCode, 400, asLogin.body);

  const logoutResponse = (inResponseTo: string) =>
    `<samlp:LogoutResponse xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_lr${randomUUID()}" Version="2.0" IssueInstant="${new Date().toISOString()}" Destination="${s.ctx.cfg.auth.externalUrl}/auth/v1/sso/saml/slo" InResponseTo="${inResponseTo}"><saml:Issuer>${IDP}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status></samlp:LogoutResponse>`;
  const back = await slo(
    redirectQuery('SAMLResponse', logoutResponse(requestId), idp.key, url.searchParams.get('RelayState') ?? undefined),
  );
  assert.equal(back.statusCode, 303, back.body);
  assert.equal(back.headers.location, `${site}/bye`);
  // Answered once only.
  const again = await slo(redirectQuery('SAMLResponse', logoutResponse(requestId), idp.key));
  assert.equal(again.statusCode, 400, again.body);
  // A LogoutResponse to no request of ours is refused.
  assert.equal((await slo(redirectQuery('SAMLResponse', logoutResponse('_nope'), idp.key))).statusCode, 400);

  // A user who didn't sign in with SAML signs out of BautaBase only.
  const local = await req('POST', '/auth/v1/signup', { email: 'local@example.com', password: 'a-long-password-1' });
  if (local.json().access_token) {
    const r = await req('POST', '/auth/v1/sso/saml/logout', {}, local.json().access_token);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().url, null);
  }
});
