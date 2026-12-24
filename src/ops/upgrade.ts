import { readFile, writeFile } from 'node:fs/promises';
import {
  checkSequence,
  readReleaseState,
  ReleaseError,
  verifyRelease,
  writeReleaseState,
  type VerifiedRelease,
} from './release.js';
import { checkUpdateLicence, type LicenceSource } from './update-licence.js';

/**
 * Rehearsed upgrades with automatic rollback (design 04). The steps talk to the running server
 * through its API, and to the containers through an UpgradeRuntime: docker compose in production,
 * an in-process stand-in in the tests.
 */

export interface UpgradeRuntime {
  /** The version running now (BAUTA_VERSION). */
  currentVersion(): Promise<string>;
  /**
   * Fetch the new version (docker pull), so a missing release fails before anything changes. With
   * a signed digest, fetch exactly `image@digest` and report the digest of what was fetched.
   */
  pull(version: string, digest?: string): Promise<{ digest?: string } | void>;
  /** Run `version`'s migrations against the database `name` (a restored copy). */
  rehearse(version: string, database: string): Promise<{ ok: boolean; output: string }>;
  dropDatabase(name: string): Promise<void>;
  /** Run `version` (recreate the container), pinned to `digest` when it is a verified release. */
  switchTo(version: string, digest?: string): Promise<void>;
  /** The digest the running version is pinned to, if any. */
  currentDigest?(): Promise<string | undefined>;
  /** Restore a backup in place without the API (when no version can start). */
  restoreBackup(version: string, backupId: string, digest?: string): Promise<{ ok: boolean; output: string }>;
}

export interface Api {
  request<T>(method: string, path: string, body?: unknown): Promise<T>;
  /** GET /health/ready, and the version it reports; null when unreachable. */
  ready(): Promise<{ ready: boolean; version: string } | null>;
}

export type Step =
  'preflight' | 'verify' | 'licence' | 'pull' | 'backup' | 'rehearsal' | 'switch' | 'rollback' | 'restore';

export interface UpgradeState {
  from: string;
  to: string;
  started_at: string;
  finished_at?: string;
  status: 'running' | 'completed' | 'aborted' | 'rolled_back' | 'restored' | 'failed';
  backup?: string;
  /** The image digest `from` ran pinned to (for rollbacks). */
  from_digest?: string;
  /** The verified release (null: an unsigned development build installed with --allow-unsigned). */
  release?: null | { version: string; sequence: number; digest: string; kid: string; fingerprint: string };
  steps: { step: Step; at: string; ok: boolean; detail: string }[];
}

export interface UpgradeOptions {
  to: string;
  force?: boolean;
  readyTimeoutMs?: number;
  pollMs?: number;
  log?: (line: string) => void;
  stateFile?: string;
  /** Verify the signed release before anything changes (BEFORE-STRIPE L6). */
  verify?: {
    /** release.json and its signature for a version; null when the release publishes none. */
    fetch(version: string): Promise<{ manifest: Buffer; signature: string } | null>;
    image: string;
    /** Where the highest accepted release sequence is kept (anti-rollback). */
    releaseStateFile: string;
    /** The deployment runs with NODE_ENV=production: unsigned releases are never installed. */
    production: boolean;
    allowUnsigned?: boolean;
    allowDowngrade?: boolean;
    trusted?: Record<string, string>;
  };
  /** Check the licence authorises updates (BEFORE-STRIPE L10); required for production deployments. */
  licence?: {
    required: boolean;
    source: LicenceSource;
    cacheFile: string;
    now?: number;
    trusted?: Record<string, string>;
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The upgrade polls its own server, which may rate-limit it ("429 Too many requests"): wait and
 * ask again, backing off up to 5 s a time and about a minute in all, rather than abort the upgrade.
 */
export function patientApi(api: Api, wait = sleep): Api {
  return {
    ready: () => api.ready(),
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        try {
          return await api.request<T>(method, path, body);
        } catch (e) {
          if (!/: 429\b/.test((e as Error).message) || attempt >= 15) throw e;
          await wait(Math.min(250 * 2 ** attempt, 5000));
        }
      }
    },
  };
}

export async function upgrade(rt: UpgradeRuntime, serverApi: Api, o: UpgradeOptions): Promise<UpgradeState> {
  const api = patientApi(serverApi);
  const log = o.log ?? (() => {});
  const poll = o.pollMs ?? 1000;
  const from = await rt.currentVersion();
  const state: UpgradeState = { from, to: o.to, started_at: new Date().toISOString(), status: 'running', steps: [] };
  const save = async () => {
    if (o.stateFile) await writeFile(o.stateFile, `${JSON.stringify(state, null, 2)}\n`);
  };
  const record = async (step: Step, ok: boolean, detail: string) => {
    state.steps.push({ step, at: new Date().toISOString(), ok, detail });
    log(`${ok ? '✓' : '✗'} ${step}: ${detail}`);
    await save();
  };
  const finish = async (status: UpgradeState['status']) => {
    state.status = status;
    state.finished_at = new Date().toISOString();
    await save();
    // The deployment history (M4.6): best effort, so a server that cannot take it (older, or down
    // after a failed switch) never changes the upgrade's outcome.
    const result = { completed: 'succeeded', aborted: 'aborted', rolled_back: 'rolled_back', restored: 'rolled_back' }[
      status as string
    ];
    await serverApi
      .request('POST', '/admin/v1/deployments', {
        version: status === 'completed' ? state.to : state.from,
        release: state.release?.version ?? null,
        previous_version: status === 'completed' ? state.from : undefined,
        source: 'upgrade',
        status: result ?? 'failed',
        started_at: state.started_at,
        finished_at: state.finished_at,
        detail: { target: state.to, outcome: status, steps: state.steps.map((x) => ({ step: x.step, ok: x.ok })) },
      })
      .catch(() => {});
    return state;
  };
  const waitReady = async (version: string) => {
    const end = Date.now() + (o.readyTimeoutMs ?? 180_000);
    while (Date.now() < end) {
      const r = await api.ready().catch(() => null);
      if (r?.ready && r.version === version) return true;
      await sleep(poll);
    }
    return false;
  };

  if (from === o.to) {
    await record('preflight', true, `already running ${o.to}`);
    return finish('completed');
  }
  state.from_digest = await rt.currentDigest?.().catch(() => undefined);

  // 0. The release is signed by a pinned release key, not older than what was accepted, and this
  // installation's licence authorises updates. Nothing has been fetched or changed yet.
  let release: VerifiedRelease | null = null;
  if (o.verify) {
    const v = o.verify;
    try {
      if (v.allowUnsigned && v.production)
        throw new ReleaseError(
          'unsigned_refused',
          '--allow-unsigned is for development builds only: this deployment runs with NODE_ENV=production, so every release must be signed',
        );
      const files = await v.fetch(o.to);
      if (!files?.signature) {
        if (!v.allowUnsigned)
          throw new ReleaseError(
            'unsigned',
            `${o.to} is not a signed release (${files ? 'release.json has no signature' : 'no release.json was found'}): refusing to install it`,
          );
        state.release = null;
        await record('verify', true, `UNSIGNED development build ${o.to}: not verified (--allow-unsigned)`);
      } else {
        release = verifyRelease(files.manifest, files.signature, { version: o.to, image: v.image }, v.trusted);
        checkSequence(release, await readReleaseState(v.releaseStateFile), v.allowDowngrade);
        state.release = {
          version: release.version,
          sequence: release.sequence,
          digest: release.digest,
          kid: release.kid,
          fingerprint: release.fingerprint,
        };
        await record(
          'verify',
          true,
          `signed release ${release.sequence} (key ${release.kid}, ${release.fingerprint}); image ${release.reference}`,
        );
      }
    } catch (e) {
      await record('verify', false, (e as Error).message);
      return finish('aborted');
    }
  }
  if (o.licence) {
    if (!o.licence.required) {
      await record('licence', true, 'development deployment: updates need no licence');
    } else {
      const a = await checkUpdateLicence({
        source: o.licence.source,
        cacheFile: o.licence.cacheFile,
        releasedAt: release?.released_at,
        now: o.licence.now,
        trusted: o.licence.trusted,
      }).catch((e: Error) => ({ authorised: false, reason: `the licence could not be checked: ${e.message}` }));
      await record('licence', a.authorised, a.reason);
      if (!a.authorised) return finish('aborted');
    }
  }

  // 1. Preflight: healthy now, and nothing in the diagnostics that would make things worse.
  const now = await api.ready().catch(() => null);
  if (!now?.ready) {
    await record('preflight', false, 'the server is not ready now: fix it before upgrading');
    return finish('aborted');
  }
  const diag = await api
    .request<{ checks: { status: string; title: string }[] }>('GET', '/admin/v1/diagnostics')
    .catch(() => null);
  const failing = diag?.checks.filter((c) => c.status === 'fail') ?? [];
  if (failing.length && !o.force) {
    await record('preflight', false, `diagnostics fail: ${failing.map((c) => c.title).join('; ')} (--force to ignore)`);
    return finish('aborted');
  }
  await record(
    'preflight',
    true,
    `running ${from}, healthy${failing.length ? ` (${failing.length} failures ignored)` : ''}`,
  );

  // 2. The new version exists.
  try {
    const got = (await rt.pull(o.to, release?.digest)) || undefined;
    if (release && got?.digest !== release.digest)
      throw new ReleaseError(
        'digest_mismatch',
        `the fetched image is ${got?.digest ?? 'of unknown digest'}, not the signed ${release.digest}`,
      );
    await record('pull', true, release ? `fetched ${release.reference} (digest verified)` : `fetched ${o.to}`);
  } catch (e) {
    await record('pull', false, `cannot fetch ${o.to}: ${(e as Error).message}`);
    return finish('aborted');
  }

  // 3. A safety backup that passed its restore test.
  const started = await api.request<{ id: string }>('POST', '/admin/v1/backups', {});
  state.backup = started.id;
  let backup: { state: string; error?: string; verification?: { status: string; details: string[] } };
  const startedAt = Date.now();
  for (;;) {
    try {
      backup = await api.request('GET', `/admin/v1/backups/${started.id}`);
    } catch (e) {
      // The backup is started in the background: its record appears a moment after the 202.
      if (/\b404\b/.test((e as Error).message) && Date.now() - startedAt < 60_000) {
        await sleep(poll);
        continue;
      }
      throw e;
    }
    if (backup.state === 'failed' || (backup.state === 'completed' && backup.verification)) break;
    await sleep(poll);
  }
  if (backup.state !== 'completed' || backup.verification?.status === 'failed') {
    await record(
      'backup',
      false,
      `the safety backup failed: ${backup.error ?? backup.verification?.details.join(' ')}`,
    );
    return finish('aborted');
  }
  await record('backup', true, `backup ${started.id} (restore test ${backup.verification?.status})`);

  // 4. Rehearsal: the new version's migrations on a restored copy of today's data.
  const copy = `bauta_upgrade_${Date.now().toString(36)}`;
  try {
    await api.request('POST', `/admin/v1/backups/${started.id}/restore`, {
      mode: 'new_database',
      database: copy,
      skip_files: true,
    });
    // The restore runs in the background: done when it is recorded; failed when nothing is running
    // any more (seen twice, so a restore that hasn't started yet isn't mistaken for a failure).
    let idle = 0;
    for (;;) {
      const b = await api.request<{ restores: { database: string }[] }>('GET', `/admin/v1/backups/${started.id}`);
      if (b.restores.some((r) => r.database === copy)) break;
      const { current } = await api.request<{ current: unknown }>('GET', '/admin/v1/backups');
      idle = current === null ? idle + 1 : 0;
      if (idle >= 2) throw new Error('the copy of the data could not be restored (see the server log)');
      await sleep(poll);
    }
    const r = await rt.rehearse(o.to, copy);
    if (!r.ok) {
      await record(
        'rehearsal',
        false,
        `${o.to}'s migrations fail on a copy of your data: ${r.output.trim().slice(-800)}`,
      );
      return finish('aborted');
    }
    await record('rehearsal', true, `${o.to}'s migrations apply to a copy of your data`);
  } catch (e) {
    await record('rehearsal', false, (e as Error).message);
    return finish('aborted');
  } finally {
    await rt.dropDatabase(copy).catch(() => {});
  }

  // 5. Switch, and wait for the new version to be ready.
  await rt.switchTo(o.to, release?.digest);
  if (await waitReady(o.to)) {
    if (release && o.verify) await writeReleaseState(o.verify.releaseStateFile, release);
    await record('switch', true, `${o.to} is running and ready`);
    return finish('completed');
  }
  await record('switch', false, `${o.to} did not become ready`);

  // 6. Roll back to the previous version.
  await rt.switchTo(from, state.from_digest);
  if (await waitReady(from)) {
    await record('rollback', true, `${from} is running again`);
    return finish('rolled_back');
  }
  await record('rollback', false, `${from} does not start on the upgraded database`);

  // 7. Last resort: restore the safety backup in place, then start the previous version.
  const restored = await rt.restoreBackup(from, started.id, state.from_digest);
  if (!restored.ok) {
    await record('restore', false, restored.output.trim().slice(-800));
    return finish('failed');
  }
  await rt.switchTo(from, state.from_digest);
  const back = await waitReady(from);
  await record('restore', back, back ? `restored ${started.id}; ${from} is running` : `${from} still does not start`);
  return finish(back ? 'restored' : 'failed');
}

/** Undo the last upgrade on request: start the previous version, and optionally restore its backup. */
export async function rollback(
  rt: UpgradeRuntime,
  api: Api,
  stateFile: string,
  o: { restoreData?: boolean; readyTimeoutMs?: number; pollMs?: number; log?: (l: string) => void },
): Promise<UpgradeState> {
  const log = o.log ?? (() => {});
  const state = JSON.parse(await readFile(stateFile, 'utf8')) as UpgradeState;
  if (o.restoreData) {
    if (!state.backup) throw new Error('The last upgrade has no safety backup to restore');
    const r = await rt.restoreBackup(state.from, state.backup, state.from_digest);
    if (!r.ok) throw new Error(`Restoring ${state.backup} failed: ${r.output.trim().slice(-500)}`);
    log(`✓ restored ${state.backup}`);
  }
  await rt.switchTo(state.from, state.from_digest);
  const end = Date.now() + (o.readyTimeoutMs ?? 180_000);
  let ok = false;
  while (Date.now() < end) {
    const r = await api.ready().catch(() => null);
    if (r?.ready && r.version === state.from) {
      ok = true;
      break;
    }
    await sleep(o.pollMs ?? 1000);
  }
  state.steps.push({
    step: 'rollback',
    at: new Date().toISOString(),
    ok,
    detail: ok ? `rolled back to ${state.from} on request` : `${state.from} did not become ready`,
  });
  state.status = ok ? (o.restoreData ? 'restored' : 'rolled_back') : 'failed';
  state.finished_at = new Date().toISOString();
  await writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  log(`${ok ? '✓' : '✗'} rollback: ${state.steps.at(-1)!.detail}`);
  return state;
}
