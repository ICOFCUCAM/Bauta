import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

// Studio's Client libraries page lists each SDK with its version. They must be the versions in the
// libraries' own package files, and every library must exist with a README and a Connect target.
const root = new URL('../../', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), 'utf8');
const page = read('studio/app/pages/libraries.js');
const connect = read('studio/app/pages/connect.js');

const libs = [
  ...page.matchAll(
    /id: '([a-z]+)',[\s\S]*?pkg: '([^']+)',\s*version: '([^']+)',\s*path: '([^']+)',\s*target: '([a-z]+)'/g,
  ),
].map(([, id, pkg, version, path, target]) => ({ id, pkg, version, path, target }));

const own: Record<string, () => string> = {
  js: () => JSON.parse(read('packages/client/package.json')).version,
  python: () => /^version = "([^"]+)"/m.exec(read('clients/python/pyproject.toml'))![1],
  dart: () => /^version: (\S+)/m.exec(read('clients/dart/pubspec.yaml'))![1],
  kotlin: () => /^version = "([^"]+)"/m.exec(read('clients/kotlin/build.gradle.kts'))![1],
  csharp: () => /<Version>([^<]+)<\/Version>/.exec(read('clients/csharp/src/Bauta/Bauta.csproj'))![1],
  // Swift packages are versioned by git tag; the page points at the main branch, as the README does.
  swift: () => (/branch: "main"/.test(read('clients/swift/README.md')) ? 'main' : 'tagged'),
};

test('the libraries page lists every SDK in the repository', () => {
  assert.deepEqual(libs.map((l) => l.id).sort(), Object.keys(own).sort());
});

test('each version is the one in the library’s own package file', () => {
  for (const l of libs) assert.equal(l.version, own[l.id](), l.id);
});

test('each library has its README in the repository and a setup in Connect', () => {
  for (const l of libs) {
    assert.ok(existsSync(new URL(`${l.path}/README.md`, root)), `${l.id}: ${l.path}/README.md`);
    assert.match(connect, new RegExp(`^  ${l.target}: \\{`, 'm'), `${l.id}: Connect target ${l.target}`);
  }
});

test('the JavaScript package name is the one in package.json', () => {
  assert.equal(libs.find((l) => l.id === 'js')?.pkg, JSON.parse(read('packages/client/package.json')).name);
});
