import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMPTY_SHA256, encodeKey, signV4 } from '../../src/storage/s3.js';

/** AWS's published Signature Version 4 examples for S3 (Amazon S3 API reference, "Examples"). */
const creds = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
  amzDate: '20130524T000000Z',
};

test('GET Object with a Range header', () => {
  const r = signV4({
    ...creds,
    method: 'GET',
    path: '/test.txt',
    headers: {
      host: 'examplebucket.s3.amazonaws.com',
      range: 'bytes=0-9',
      'x-amz-content-sha256': EMPTY_SHA256,
      'x-amz-date': creds.amzDate,
    },
    payloadHash: EMPTY_SHA256,
  });
  assert.equal(r.signedHeaders, 'host;range;x-amz-content-sha256;x-amz-date');
  assert.equal(r.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

test('GET Bucket (List Objects) with a query string', () => {
  const r = signV4({
    ...creds,
    method: 'GET',
    path: '/',
    query: { 'max-keys': '2', prefix: 'J' },
    headers: {
      host: 'examplebucket.s3.amazonaws.com',
      'x-amz-content-sha256': EMPTY_SHA256,
      'x-amz-date': creds.amzDate,
    },
    payloadHash: EMPTY_SHA256,
  });
  assert.equal(r.signature, '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
});

test('object keys are encoded as S3 expects', () => {
  assert.equal(encodeKey('photos/2024 summer/a+b(1).jpg'), 'photos/2024%20summer/a%2Bb%281%29.jpg');
  assert.equal(encodeKey('a/b', false), 'a%2Fb');
  assert.equal(encodeKey('ünïcode~-_.'), '%C3%BCn%C3%AFcode~-_.');
});
