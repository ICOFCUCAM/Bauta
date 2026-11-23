// Keeps every version number in step.
//   node scripts/version.mjs 0.17.0     set the version everywhere
//   node scripts/version.mjs --check    fail if they differ (CI)
//   node scripts/version.mjs --check 0.17.0   ...or differ from 0.17.0 (release tags)
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const files = {
  'package.json': [/("version":\s*")([^"]+)(")/],
  'packages/client/package.json': [/("version":\s*")([^"]+)(")/],
  'src/version.ts': [/(VERSION = ')([^']+)(')/],
  // The lock file names the root package twice: at the top and under packages[""].
  'package-lock.json': [
    /^(\{\s*"name":\s*"stopalava",\s*"version":\s*")([^"]+)(")/,
    /("":\s*\{\s*"name":\s*"stopalava",\s*"version":\s*")([^"]+)(")/,
  ],
};

const read = () =>
  Object.entries(files).flatMap(([f, patterns]) => {
    const text = readFileSync(path.join(root, f), 'utf8');
    return patterns.map((re) => ({ file: f, version: re.exec(text)?.[2] }));
  });

const args = process.argv.slice(2);
if (args[0] === '--check') {
  const found = read();
  const want = args[1] ?? found[0].version;
  const bad = found.filter((x) => x.version !== want);
  if (bad.length) {
    console.error(`Version mismatch (expected ${want}):\n${bad.map((b) => `  ${b.file}: ${b.version}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`All versions are ${want}.`);
} else if (/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(args[0] ?? '')) {
  for (const [f, patterns] of Object.entries(files)) {
    let text = readFileSync(path.join(root, f), 'utf8');
    for (const re of patterns) text = text.replace(re, `$1${args[0]}$3`);
    writeFileSync(path.join(root, f), text);
  }
  console.log(`Set version ${args[0]} in ${Object.keys(files).join(', ')}.`);
} else {
  console.error('Usage: node scripts/version.mjs <x.y.z> | --check [x.y.z]');
  process.exit(2);
}
