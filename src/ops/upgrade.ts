import { readFile, writeFile } from 'node:fs/promises';

/**
 * Rehearsed upgrades with automatic rollback (design 04). The steps talk to the running server
 * through its API, and to the containers through an UpgradeRuntime: docker compose in production,
 * an in-process stand-in in the tests.
 */

export interface UpgradeRuntime {
  /** The version running now (STOPALAVA_VERSION). */
  currentVersion(): Promise<string>;
  /** Fetch the new version (docker pull), so a missing release fails before anything changes. */
  pull(version: string): Promise<void>;
  /** Run `version`'s migrations against the database `name` (a restored copy). */
  rehearse(version: string, database: string): Promise<{ ok: boolean; output: string }>;
  dropDatabase(name: string): Promise<void>;
  /** Run `version` (recreate the container). */
  switchTo(version: string): Promise<void>;
  /** Restore a backup in place without the API (when no version can start). */
  restoreBackup(version: string, backupId: string): Promise<{ ok: boolean; output: string }>;
}

export interface Api {
  request<T>(method: string, path: string, body?: unknown): Promise<T>;
  /** GET /health/ready, and the version it reports; null when unreachable. */
  ready(): Promise<{ ready: boolean; version: string } | null>;
}

export type Step = 'preflight' | 'pull' | 'backup' | 'rehearsal' | 'switch' | 'rollback' | 'restore';

export interface UpgradeState {
  from: string;
  to: string;
  started_at: string;
  finished_at?: string;
  status: 'running' | 'completed' | 'aborted' | 'rolled_back' | 'restored' | 'failed';
  backup?: string;
  steps: { step: Step; at: string; ok: boolean; detail: string }[];
}

export interface UpgradeOptions {
  to: string;
  force?: boolean;
  readyTimeoutMs?: number;
  pollMs?: number;
  log?: (line: string) => void;
  stateFile?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function upgrade(rt: UpgradeRuntime, api: Api, o: UpgradeOptions): Promise<UpgradeState> {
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
    await rt.pull(o.to);
    await record('pull', true, `fetched ${o.to}`);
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
  const copy = `stopalava_upgrade_${Date.now().toString(36)}`;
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
  await rt.switchTo(o.to);
  if (await waitReady(o.to)) {
    await record('switch', true, `${o.to} is running and ready`);
    return finish('completed');
  }
  await record('switch', false, `${o.to} did not become ready`);

  // 6. Roll back to the previous version.
  await rt.switchTo(from);
  if (await waitReady(from)) {
    await record('rollback', true, `${from} is running again`);
    return finish('rolled_back');
  }
  await record('rollback', false, `${from} does not start on the upgraded database`);

  // 7. Last resort: restore the safety backup in place, then start the previous version.
  const restored = await rt.restoreBackup(from, started.id);
  if (!restored.ok) {
    await record('restore', false, restored.output.trim().slice(-800));
    return finish('failed');
  }
  await rt.switchTo(from);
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
    const r = await rt.restoreBackup(state.from, state.backup);
    if (!r.ok) throw new Error(`Restoring ${state.backup} failed: ${r.output.trim().slice(-500)}`);
    log(`✓ restored ${state.backup}`);
  }
  await rt.switchTo(state.from);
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
