import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cycloneDx, purl } from '../../src/compliance/sbom.js';
import { MAPPINGS } from '../../src/compliance/mapping.js';

test('purl encodes scopes and versions', () => {
  assert.equal(purl('fastify', '5.1.0'), 'pkg:npm/fastify@5.1.0');
  assert.equal(purl('@scope/pkg', '1.0.0-rc.1'), 'pkg:npm/%40scope/pkg@1.0.0-rc.1');
});

test('the SBOM leaves out development packages and resolves nested dependencies like npm', () => {
  const bom = cycloneDx(
    {
      name: 'app',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0', dependencies: { a: '^1', '@s/b': '^2' } },
        'node_modules/a': { version: '1.2.0', license: 'MIT', dependencies: { c: '^1' } },
        'node_modules/a/node_modules/c': { version: '1.0.0' },
        'node_modules/c': { version: '2.0.0' },
        'node_modules/@s/b': {
          version: '2.0.0',
          license: '(MIT OR Apache-2.0)',
          optional: true,
          integrity: 'sha512-' + Buffer.alloc(64, 1).toString('base64'),
          dependencies: { c: '^2' },
        },
        'node_modules/typescript': { version: '5.0.0', dev: true },
        'node_modules/linked': { link: true },
      },
    },
    { name: 'app', version: '1.0.0', timestamp: '2026-01-01T00:00:00.000Z', serialNumber: 'urn:uuid:x' },
  );
  assert.equal(bom.bomFormat, 'CycloneDX');
  assert.deepEqual(
    bom.components.map((c) => c.purl),
    ['pkg:npm/%40s/b@2.0.0', 'pkg:npm/a@1.2.0', 'pkg:npm/c@1.0.0', 'pkg:npm/c@2.0.0'],
  );
  const b = bom.components.find((c) => c.name === '@s/b')!;
  assert.equal(b.scope, 'optional');
  assert.deepEqual(b.licenses, [{ expression: '(MIT OR Apache-2.0)' }]);
  assert.equal((b.hashes as { content: string }[])[0].content, '01'.repeat(64));
  const deps = Object.fromEntries(bom.dependencies.map((d) => [d.ref, d.dependsOn]));
  assert.deepEqual(deps['pkg:npm/app@1.0.0'], ['pkg:npm/%40s/b@2.0.0', 'pkg:npm/a@1.2.0']);
  assert.deepEqual(deps['pkg:npm/a@1.2.0'], ['pkg:npm/c@1.0.0'], 'its own nested copy');
  assert.deepEqual(deps['pkg:npm/%40s/b@2.0.0'], ['pkg:npm/c@2.0.0'], 'the top-level copy');
});

test('every mapped control is evidence, never a claim', () => {
  for (const m of MAPPINGS) {
    assert.ok(m.soc2.length + m.iso27001.length + m.gdpr.length > 0, m.file);
    for (const c of m.soc2) assert.match(c, /^(CC\d\.\d|A1\.\d)$/);
    for (const c of m.iso27001) assert.match(c, /^[5-8]\.\d{1,2}$/);
    for (const c of m.gdpr) assert.match(c, /^Art\. 32\(1\)\([a-d]\)$/);
    assert.doesNotMatch(m.title, /complian/i);
  }
});
