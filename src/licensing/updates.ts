import { IMAGE } from '../cli/deploy.js';
import { fetchRelease, ReleaseError, sequenceOf, verifyRelease, type VerifiedRelease } from '../ops/release.js';
import { releaseKeys } from '../ops/release-keys.js';
import type { LicenceReport } from './service.js';

/** What Studio's licence page shows about updates (BEFORE-STRIPE L6, L7, L10). */
export interface UpdateReport {
  /** The release this server runs (BAUTA_RELEASE, else its version). */
  current: string;
  checked_at: string;
  /** The latest release, when its signed manifest verified. */
  latest: null | Pick<
    VerifiedRelease,
    'version' | 'sequence' | 'released_at' | 'image' | 'digest' | 'kid' | 'fingerprint' | 'reference'
  >;
  /** The signature check: verified, or why the latest release could not be read or trusted. */
  signature: { verified: boolean; error: string | null };
  /** True when the latest signed release is newer than the one running; null when unknown. */
  update_available: boolean | null;
  /** Whether this installation's licence covers the latest release. */
  updates_authorised: boolean;
  /** One sentence for the admin. */
  summary: string;
}

const CACHE_MS = 10 * 60_000;

/**
 * Reads the latest signed release manifest when an admin asks ("Check for updates" in Studio),
 * never in the background: the backend is never slowed or made to depend on it, and an
 * unreachable release site only means "could not check". The request is a plain GET of a public
 * file: no installation id, licence or data is sent.
 */
export class UpdateChecker {
  private cached?: { at: number; report: UpdateReport };

  constructor(
    private url: string | null,
    private current: string,
    private fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
    private trusted: () => Record<string, string> = releaseKeys,
    private now: () => number = Date.now,
  ) {}

  async check(licence: LicenceReport, refresh = false): Promise<UpdateReport> {
    // A refresh reads again at most once a minute, so the check can't be used to make this server
    // send requests in a loop.
    const age = this.cached ? this.now() - this.cached.at : Infinity;
    if (age < (refresh ? 60_000 : CACHE_MS)) return this.judge(this.cached!.report, licence);
    const base = { current: this.current, checked_at: new Date(this.now()).toISOString() };
    let report: UpdateReport;
    if (!this.url) {
      report = this.empty(base, 'Update checks are off (UPDATE_CHECK_URL=off).');
    } else {
      try {
        const files = await fetchRelease(this.url, this.fetchImpl);
        if (!files) throw new ReleaseError('unsigned', 'no release manifest was found');
        if (!files.signature) throw new ReleaseError('unsigned', 'the latest release is not signed');
        const r = verifyRelease(files.manifest, files.signature, { image: IMAGE }, this.trusted());
        const cur = sequenceOf(this.current);
        report = {
          ...base,
          latest: {
            version: r.version,
            sequence: r.sequence,
            released_at: r.released_at,
            image: r.image,
            digest: r.digest,
            kid: r.kid,
            fingerprint: r.fingerprint,
            reference: r.reference,
          },
          signature: { verified: true, error: null },
          update_available: cur === null ? null : r.sequence > cur,
          updates_authorised: false,
          summary: '',
        };
      } catch (e) {
        report = { ...this.empty(base, ''), signature: { verified: false, error: (e as Error).message } };
      }
    }
    this.cached = { at: this.now(), report };
    return this.judge(report, licence);
  }

  private empty(base: { current: string; checked_at: string }, summary: string): UpdateReport {
    return {
      ...base,
      latest: null,
      signature: { verified: false, error: null },
      update_available: null,
      updates_authorised: false,
      summary,
    };
  }

  /** The licence part is judged on every call: activating a licence shows at once. */
  private judge(r: UpdateReport, licence: LicenceReport): UpdateReport {
    let authorised = licence.updates_authorised;
    if (authorised && r.latest && licence.licence) {
      const until = Date.parse(licence.licence.updates_until) + licence.licence.grace_days * 86_400_000;
      authorised = Date.parse(r.latest.released_at) <= until;
    }
    let summary = r.summary;
    if (r.latest) {
      const what =
        r.update_available === true
          ? `Bauta ${r.latest.version} is available (running ${r.current}).`
          : r.update_available === false
            ? `Bauta ${r.current} is up to date (latest ${r.latest.version}).`
            : `The latest release is ${r.latest.version}; this server runs the development build ${r.current}.`;
      summary = `${what} ${authorised ? 'Your licence authorises it.' : 'Your licence does not authorise it: production upgrades need a licence that covers updates.'}`;
    } else if (r.signature.error) {
      summary = `Could not check for updates: ${r.signature.error}.`;
    }
    return { ...r, updates_authorised: authorised, summary };
  }
}
