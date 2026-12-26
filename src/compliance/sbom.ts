import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A CycloneDX 1.5 SBOM of BautaBase's own runtime dependencies, read from npm's lockfile
 * (package-lock.json, or node_modules/.package-lock.json in the container image, which keeps
 * only what is installed). Development-only packages are left out: they are not shipped.
 */

interface LockPackage {
  name?: string;
  version?: string;
  license?: string;
  integrity?: string;
  dev?: boolean;
  optional?: boolean;
  devOptional?: boolean;
  link?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface Lockfile {
  name?: string;
  version?: string;
  lockfileVersion?: number;
  packages?: Record<string, LockPackage>;
}

export interface CycloneDx {
  bomFormat: 'CycloneDX';
  specVersion: '1.5';
  serialNumber: string;
  version: 1;
  metadata: Record<string, unknown>;
  components: Record<string, unknown>[];
  dependencies: { ref: string; dependsOn: string[] }[];
}

const root = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Package URL for an npm package (pkg:npm/%40scope/name@1.2.3). */
export function purl(name: string, version: string): string {
  const n = name.startsWith('@') ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${n}@${encodeURIComponent(version)}`;
}

/** The lockfile and where it was read from. */
export async function readLockfile(dir = root()): Promise<{ lock: Lockfile; source: string }> {
  for (const f of ['package-lock.json', path.join('node_modules', '.package-lock.json')]) {
    try {
      return { lock: JSON.parse(await readFile(path.join(dir, f), 'utf8')) as Lockfile, source: f };
    } catch {
      /* try the next */
    }
  }
  throw new Error('No package-lock.json (or node_modules/.package-lock.json) next to the BautaBase installation');
}

const nameOf = (key: string, p: LockPackage) => p.name ?? key.slice(key.lastIndexOf('node_modules/') + 13);

/** Where npm finds `dep` from the package at `from` (its own node_modules, then each parent's). */
function resolve(packages: Record<string, LockPackage>, from: string, dep: string): string | null {
  let base = from;
  for (;;) {
    const key = base ? `${base}/node_modules/${dep}` : `node_modules/${dep}`;
    if (packages[key]) return key;
    if (!base) return null;
    const i = base.lastIndexOf('/node_modules/');
    base = i < 0 ? '' : base.slice(0, i);
  }
}

/** Build the SBOM. `meta` names the application (BautaBase) when the lockfile has no root entry. */
export function cycloneDx(
  lock: Lockfile,
  meta: { name: string; version: string; timestamp?: string; serialNumber?: string },
): CycloneDx {
  const packages = lock.packages ?? {};
  const rootPkg = packages[''] ?? {};
  const appName = rootPkg.name ?? lock.name ?? meta.name;
  const appVersion = rootPkg.version ?? lock.version ?? meta.version;
  const appRef = purl(appName, appVersion);
  const refs = new Map<string, string>();
  const components: Record<string, unknown>[] = [];
  const keys = Object.keys(packages)
    .filter((k) => k && !packages[k].link && !packages[k].dev && packages[k].version)
    .sort();
  for (const key of keys) {
    const p = packages[key];
    const name = nameOf(key, p);
    const ref = purl(name, p.version!);
    refs.set(key, ref);
    if (components.some((c) => c['bom-ref'] === ref)) continue; // the same version installed twice
    const c: Record<string, unknown> = {
      type: 'library',
      'bom-ref': ref,
      name,
      version: p.version,
      purl: ref,
      scope: p.optional || p.devOptional ? 'optional' : 'required',
    };
    if (p.license) c.licenses = [{ expression: p.license }];
    const m = /^sha512-([A-Za-z0-9+/=]+)$/.exec(p.integrity ?? '');
    if (m) c.hashes = [{ alg: 'SHA-512', content: Buffer.from(m[1], 'base64').toString('hex') }];
    components.push(c);
  }
  const depsOf = (key: string, p: LockPackage) =>
    [
      ...new Set(
        Object.keys({ ...p.dependencies, ...p.optionalDependencies, ...p.peerDependencies })
          .map((d) => resolve(packages, key, d))
          .filter((k): k is string => Boolean(k && refs.has(k)))
          .map((k) => refs.get(k)!),
      ),
    ].sort();
  const dependencies = new Map<string, Set<string>>();
  const add = (ref: string, on: string[]) => {
    const s = dependencies.get(ref) ?? new Set<string>();
    for (const d of on) s.add(d);
    dependencies.set(ref, s);
  };
  add(
    appRef,
    packages['']
      ? depsOf('', rootPkg)
      : // The installed-packages lockfile has no root entry: everything at the top level.
        keys.filter((k) => !k.slice(13).includes('/node_modules/')).map((k) => refs.get(k)!),
  );
  for (const key of keys) add(refs.get(key)!, depsOf(key, packages[key]));
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: meta.serialNumber ?? `urn:uuid:${randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: meta.timestamp ?? new Date().toISOString(),
      tools: { components: [{ type: 'application', name: 'bauta', version: meta.version }] },
      component: { type: 'application', 'bom-ref': appRef, name: appName, version: appVersion, purl: appRef },
      properties: [{ name: 'bauta:lockfile', value: `npm lockfileVersion ${lock.lockfileVersion ?? 'unknown'}` }],
    },
    components,
    dependencies: [...dependencies].map(([ref, s]) => ({ ref, dependsOn: [...s].sort() })),
  };
}
