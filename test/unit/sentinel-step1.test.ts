import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileRules, inspect, validateRule } from '../../src/sentinel/rules.js';
import { judge, sniff } from '../../src/sentinel/uploads.js';
import { headAndTail, isPrivateAddress } from '../../src/sentinel/index.js';
import { loadConfig, parseTrustProxy } from '../../src/config.js';

const core = JSON.parse(readFileSync(new URL('../../rules/core.json', import.meta.url), 'utf8'));
const rules = compileRules(core.rules.map(validateRule), 'core');
const hits = (body: string) =>
  inspect(rules, { path: '', query: '', headers: '', ua: '', auth: '', body }, 1024 * 1024).map((m) => m.ruleId);

test('sniff and judge: disguised programs and pages are blocked, honest files pass', () => {
  const pe = Buffer.from('MZ\x90\x00rest', 'latin1');
  assert.equal(sniff(pe), 'executable/pe');
  assert.equal(sniff(Buffer.from('\x7fELF', 'latin1')), 'executable/elf');
  assert.equal(sniff(Buffer.from([0xcf, 0xfa, 0xed, 0xfe])), 'executable/macho');
  assert.equal(sniff(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="x">')), 'image/svg+xml');
  assert.equal(sniff(Buffer.from('\uFEFF  <!-- c --><svg>')), 'image/svg+xml');
  assert.equal(sniff(Buffer.from('<!DOCTYPE html><p>')), 'text/html');
  assert.equal(sniff(Buffer.from('plain words')), null);

  assert.equal(judge('image/png', pe)?.kind, 'upload_blocked');
  assert.equal(judge('application/pdf', pe)?.kind, 'upload_blocked');
  assert.equal(judge('application/octet-stream', pe), null);
  assert.equal(judge('application/x-msdownload; charset=binary', pe), null);
  assert.equal(judge('text/plain', Buffer.from('#!/bin/sh')), null, 'a script as text');
  assert.equal(judge('text/html', Buffer.from('#!/bin/sh'))?.kind, 'upload_blocked');
  assert.equal(judge('image/jpeg', Buffer.from('<html><body>'))?.kind, 'upload_blocked');
  assert.equal(judge('image/png', Buffer.from('<svg onload=x>'))?.kind, 'upload_blocked');
  assert.equal(judge('image/svg+xml', Buffer.from('<svg><script>x</script></svg>'))?.kind, 'upload_flagged');
  assert.equal(judge('image/svg+xml', Buffer.from('<svg><a href="javascript:x"/></svg>'))?.kind, 'upload_flagged');
  assert.equal(judge('image/svg+xml', Buffer.from('<svg><circle r="1"/></svg>')), null);
  assert.equal(judge('image/png', Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.kind, 'upload_flagged', 'a JPEG named PNG');
  assert.equal(judge('image/jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0])), null);
  assert.equal(judge('image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47])), null);
});

test('the rewritten xss-handler and ssti rules still match, and stay fast on hostile input', () => {
  assert.ok(hits('<img src=x onerror=alert(1)>').includes('xss-handler'));
  assert.ok(hits('<svg/onload = alert(1)>').includes('xss-handler'));
  assert.ok(hits(`<div ${'a'.repeat(150)} onclick=x>`).includes('xss-handler'));
  assert.ok(!hits(`<div ${'a'.repeat(250)} onclick=x>`).includes('xss-handler'), 'more than 200 characters away');
  assert.ok(!hits('<b>bold</b> onerror=1').includes('xss-handler'), 'not inside a tag');
  assert.ok(!hits('the onload event').includes('xss-handler'));
  assert.ok(hits('{{ self.__init__ }}').includes('ssti'));
  assert.ok(hits('{{7*7}}').includes('ssti'));
  assert.ok(hits("{{''.__class__.__mro__}}").includes('ssti'));
  assert.ok(!hits('{{ name }}').includes('ssti'));
  assert.ok(!hits('{{ self. ').includes('ssti'), 'not closed');
  assert.ok(hits('<%= 7*7 %>').includes('ssti'));
  assert.ok(hits('#{7*7}').includes('ssti'));

  for (const unit of ['<', ' onload', '{', '{{7*7', '${']) {
    const body = unit.repeat(Math.ceil((256 * 1024) / unit.length));
    const t = performance.now();
    hits(body);
    assert.ok(performance.now() - t < 1000, `${JSON.stringify(unit)} took too long`);
  }
});

test('headAndTail keeps the start and the end of a long body', () => {
  assert.equal(headAndTail('short', 10), 'short');
  const s = `${'a'.repeat(10)}MIDDLE${'b'.repeat(10)}`;
  assert.equal(headAndTail(s, 10), 'aaaaa\nbbbbb');
});

test('isPrivateAddress', () => {
  for (const ip of [
    '10.1.2.3',
    '127.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.1.1',
    '100.64.0.1',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:10.0.0.1',
  ])
    assert.ok(isPrivateAddress(ip), ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '203.0.113.7', '2001:db8::1', '::ffff:1.1.1.1'])
    assert.ok(!isPrivateAddress(ip), ip);
});

test('TRUST_PROXY: false, true, hop counts, and lists of addresses and ranges', () => {
  const p: string[] = [];
  assert.equal(parseTrustProxy(undefined, p), false);
  assert.equal(parseTrustProxy('false', p), false);
  assert.equal(parseTrustProxy('true', p), true);
  assert.equal(parseTrustProxy('2', p), 2);
  assert.deepEqual(parseTrustProxy('10.0.0.0/8, 192.168.1.5,loopback,fd00::/8', p), [
    '10.0.0.0/8',
    '192.168.1.5',
    'loopback',
    'fd00::/8',
  ]);
  assert.deepEqual(p, []);
  parseTrustProxy('yes', p);
  parseTrustProxy('10.0.0.0/33', p);
  parseTrustProxy('11', p);
  assert.equal(p.length, 3);
  assert.match(p[0], /"yes" is not/);
});

test('Sentinel step 1 settings: defaults, profiles and validation', () => {
  const c = loadConfig({});
  assert.equal(c.sentinel.inspectBytes, 256 * 1024);
  assert.equal(c.sentinel.largeBodies, 'inspect');
  assert.deepEqual(c.sentinel.uploads, {
    checks: 'block',
    clamav: '',
    clamavTimeoutMs: 30_000,
    clamavMaxBytes: 25 * 1024 * 1024,
    clamavOnError: 'allow',
    quarantine: false,
  });
  const hr = loadConfig({ SECURITY_PROFILE: 'high-risk' });
  assert.equal(hr.sentinel.largeBodies, 'reject');
  assert.equal(hr.sentinel.uploads.clamavOnError, 'reject');
  assert.equal(
    loadConfig({ SENTINEL_CLAMAV: '/run/clamav/clamd.ctl' }).sentinel.uploads.clamav,
    '/run/clamav/clamd.ctl',
  );
  assert.equal(loadConfig({ SENTINEL_CLAMAV: 'clamav:3310' }).sentinel.uploads.clamav, 'clamav:3310');
  assert.deepEqual(loadConfig({ TRUST_PROXY: '10.0.0.0/8' }).sentinel.trustProxy, ['10.0.0.0/8']);
  for (const env of [
    { SENTINEL_CLAMAV: 'clamav' },
    { SENTINEL_UPLOAD_CHECKS: 'maybe' },
    { SENTINEL_LARGE_BODIES: 'drop' },
    { SENTINEL_CLAMAV_ON_ERROR: 'retry' },
    { TRUST_PROXY: 'everyone' },
  ])
    assert.throws(() => loadConfig(env), JSON.stringify(env));
});
