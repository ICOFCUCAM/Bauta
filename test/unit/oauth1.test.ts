import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorizationHeader, pct, signatureBase, sign } from '../../src/auth/oauth1.js';

// Twitter's published example of a signed OAuth 1.0a request ("Creating a signature").
const EXAMPLE = {
  url: 'https://api.twitter.com/1.1/statuses/update.json?include_entities=true',
  consumerKey: 'xvz1evFS4wEEPTGEFPHBog',
  consumerSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
  token: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb',
  tokenSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
  nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg',
  timestamp: '1318622958',
  status: 'Hello Ladies + Gentlemen, a signed OAuth request!',
};

test('OAuth 1.0a: percent-encoding follows RFC 3986', () => {
  assert.equal(pct("Ladies + Gentlemen!*'()~"), 'Ladies%20%2B%20Gentlemen%21%2A%27%28%29~');
});

test('OAuth 1.0a: the signature base string and HMAC-SHA1 signature match the published example', () => {
  const base = signatureBase('POST', EXAMPLE.url, [
    ['status', EXAMPLE.status],
    ['oauth_consumer_key', EXAMPLE.consumerKey],
    ['oauth_nonce', EXAMPLE.nonce],
    ['oauth_signature_method', 'HMAC-SHA1'],
    ['oauth_timestamp', EXAMPLE.timestamp],
    ['oauth_token', EXAMPLE.token],
    ['oauth_version', '1.0'],
  ]);
  assert.ok(
    base.startsWith('POST&https%3A%2F%2Fapi.twitter.com%2F1.1%2Fstatuses%2Fupdate.json&include_entities%3Dtrue'),
  );
  assert.equal(sign(base, EXAMPLE.consumerSecret, EXAMPLE.tokenSecret), 'hCtSmYh+iHYCEqBWrE7C7hYmtUk=');

  const header = authorizationHeader(
    'POST',
    EXAMPLE.url,
    {
      consumerKey: EXAMPLE.consumerKey,
      consumerSecret: EXAMPLE.consumerSecret,
      token: EXAMPLE.token,
      tokenSecret: EXAMPLE.tokenSecret,
    },
    {},
    { status: EXAMPLE.status },
    { nonce: EXAMPLE.nonce, timestamp: EXAMPLE.timestamp },
  );
  assert.match(header, /^OAuth /);
  assert.match(header, /oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"/);
  assert.match(header, /oauth_signature_method="HMAC-SHA1"/);
});

test('OAuth 1.0a: a request without a token is keyed by the consumer secret and an empty token secret', () => {
  const h1 = authorizationHeader(
    'POST',
    'https://api.example.com/oauth/request_token',
    { consumerKey: 'ck', consumerSecret: 'cs' },
    { oauth_callback: 'https://app.example.com/auth/v1/callback' },
    {},
    { nonce: 'n', timestamp: '1' },
  );
  const sig = decodeURIComponent(/oauth_signature="([^"]+)"/.exec(h1)![1]);
  const base = signatureBase('POST', 'https://api.example.com/oauth/request_token', [
    ['oauth_consumer_key', 'ck'],
    ['oauth_nonce', 'n'],
    ['oauth_signature_method', 'HMAC-SHA1'],
    ['oauth_timestamp', '1'],
    ['oauth_version', '1.0'],
    ['oauth_callback', 'https://app.example.com/auth/v1/callback'],
  ]);
  assert.equal(sig, sign(base, 'cs', ''));
  assert.doesNotMatch(h1, /oauth_token=/);
});
