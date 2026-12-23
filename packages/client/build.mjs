// Builds the ES module (dist/) and CommonJS (dist/cjs/) versions, each with type declarations.
// Works with TypeScript 5.9, 6 and 7. TypeScript 7 doesn't export typescript/bin/tsc, so the
// compiler is found through the package's "bin" field.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const pkgJson = createRequire(import.meta.url).resolve('typescript/package.json');
const { bin } = JSON.parse(readFileSync(pkgJson, 'utf8'));
const tsc = path.join(path.dirname(pkgJson), typeof bin === 'string' ? bin : bin.tsc);
rmSync('dist', { recursive: true, force: true });
execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json'], { stdio: 'inherit' });
execFileSync(process.execPath, [tsc, '-p', 'tsconfig.cjs.json'], { stdio: 'inherit' });
mkdirSync('dist/cjs', { recursive: true });
// Files in dist/cjs are CommonJS even though this package is "type": "module".
writeFileSync('dist/cjs/package.json', '{ "type": "commonjs" }\n');
