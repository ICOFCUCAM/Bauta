import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { LicenceError, statusOf, verifyLicence, type LicencePayload, type LicenceState } from '../licensing/format.js';
import { trustedKeys } from '../licensing/keys.js';

/**
 * Update authorisation (BEFORE-STRIPE L10): before `bauta upgrade` installs a release on a
 * production deployment, the deployment's own signed licence must authorise updates. Only the
 * upgrade command checks: the running backend is never blocked, slowed or contacted beyond reading
 * its licence.
 *
 * The licence is read from the deployment (its database), verified here against the licensor keys
 * pinned in this binary, and cached next to .upgrade.json. When the deployment cannot be read, the
 * cached signed licence is verified instead; with no valid licence, updates are not authorised
 * (never "authorised" by default). Nothing is sent anywhere: no request leaves this machine for the
 * check, and nothing about the installation, its users or its data is included anywhere.
 */

export interface LicenceSource {
  /** The active licence text and the installation id; null when no licence is active. */
  read(): Promise<{ licence: string | null; installation_id: string }>;
}

export interface UpdateAuthorisation {
  authorised: boolean;
  /** Where the licence came from. */
  source: 'deployment' | 'cache' | 'none';
  state: LicenceState;
  licence_id: string | null;
  updates_until: string | null;
  reason: string;
}

interface Cache {
  installation_id: string;
  licence: string;
  cached_at: string;
}

export async function checkUpdateLicence(o: {
  source: LicenceSource;
  cacheFile: string;
  /** The signed release date: a release published after the update entitlement ended is not covered. */
  releasedAt?: string;
  now?: number;
  trusted?: Record<string, string>;
}): Promise<UpdateAuthorisation> {
  const now = o.now ?? Date.now();
  const trusted = o.trusted ?? trustedKeys();
  let licence: string | null = null;
  let installation: string | null = null;
  let source: UpdateAuthorisation['source'] = 'deployment';
  let unreachable = '';
  try {
    const r = await o.source.read();
    licence = r.licence;
    installation = r.installation_id;
    // The deployment says what is active now: a removed licence is no longer cached.
    if (!licence) await rm(o.cacheFile, { force: true });
  } catch (e) {
    unreachable = (e as Error).message;
    const cached = await readCache(o.cacheFile);
    if (cached) {
      licence = cached.licence;
      installation = cached.installation_id;
      source = 'cache';
    } else source = 'none';
  }
  const no = (state: LicenceState, reason: string, p?: LicencePayload): UpdateAuthorisation => ({
    authorised: false,
    source,
    state,
    licence_id: p?.id ?? null,
    updates_until: p ? (p.updates_until ?? p.expires_at) : null,
    reason,
  });
  if (!licence || !installation) {
    return no(
      'unlicensed',
      unreachable && source === 'none'
        ? `The deployment's licence could not be read (${unreachable}) and no cached licence is available. Updates need a licence that authorises them.`
        : 'No licence is activated on this deployment. Production updates need a licence that authorises them: activate one (Studio → Settings → Licence), or upgrade a development deployment.',
    );
  }
  let p: LicencePayload;
  try {
    p = verifyLicence(licence, trusted);
  } catch (e) {
    return no(
      'unlicensed',
      `The ${source === 'cache' ? 'cached ' : ''}licence does not verify: ${(e as LicenceError).message}.`,
    );
  }
  if (!p.installations.includes(installation))
    return no('unlicensed', `The licence ${p.id} is for another installation (this one is ${installation}).`, p);
  const st = statusOf(p, now);
  const until = p.updates_until ?? p.expires_at;
  if (!st.updates_authorised) {
    const why =
      st.state === 'expired'
        ? `The licence ${p.id} expired on ${p.expires_at.slice(0, 10)} and its grace period has ended. Your backend keeps running; renew the licence to install updates.`
        : st.state === 'not_yet_valid'
          ? `The licence ${p.id} starts on ${p.starts_at.slice(0, 10)}.`
          : `The licence ${p.id} covers updates released until ${until.slice(0, 10)}. Renew it to install newer releases.`;
    return no(st.state, why, p);
  }
  const coveredUntil = Date.parse(until) + p.grace_days * 86_400_000;
  if (o.releasedAt && Date.parse(o.releasedAt) > coveredUntil)
    return no(
      st.state,
      `This release was published on ${o.releasedAt.slice(0, 10)}, after the licence ${p.id}'s update entitlement (until ${until.slice(0, 10)}). Renew it to install this release.`,
      p,
    );
  if (source === 'deployment')
    await writeCache(o.cacheFile, { installation_id: installation, licence, cached_at: new Date(now).toISOString() });
  return {
    authorised: true,
    source,
    state: st.state,
    licence_id: p.id,
    updates_until: until,
    reason:
      source === 'cache'
        ? `Updates authorised by the cached licence ${p.id} (the deployment could not be read: ${unreachable}).`
        : `Updates authorised by the licence ${p.id} (until ${until.slice(0, 10)}).`,
  };
}

async function readCache(file: string): Promise<Cache | null> {
  try {
    const c = JSON.parse(await readFile(file, 'utf8')) as Cache;
    return typeof c.licence === 'string' && typeof c.installation_id === 'string' ? c : null;
  } catch {
    return null;
  }
}

async function writeCache(file: string, c: Cache) {
  await writeFile(`${file}.tmp`, `${JSON.stringify(c, null, 2)}\n`, { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}
