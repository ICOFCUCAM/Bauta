import { bold, CliError, dim, green, red, table, yellow, type Io } from './out.js';
import type { Target } from './target.js';

/**
 * `bauta opalava`: connect this project to OPALAVA, compare and confirm fingerprints, see the
 * connection, rotate BautaBase's key and disconnect (docs/security.md#opalava-connector). Locally with
 * the service key; remotely with a token or session of an owner (security:read for `status`).
 */

interface KeyView {
  key_id: string;
  fingerprint: string;
  fingerprint_display: string;
  source: string;
  confirmed: boolean;
}
interface Status {
  connected: boolean;
  url?: string;
  installation_id?: string;
  status?: string;
  confirmed?: boolean;
  bauta_key?: { key_id: string; fingerprint_display: string };
  opalava_keys?: KeyView[];
  auto_apply?: string[];
  events?: { last_batch_at: string | null; last_batch_sequence: number | null; last_error: string | null };
  decisions?: { last_poll_at: string | null; last_error: string | null; by_status: Record<string, number> };
  spool?: { rows: number; max_rows: number; dropped: number };
  restrictions?: Record<string, number>;
}

const USAGE =
  'bauta opalava connect <opalava-url> <enrollment-token> [--name n] | status [--json] | confirm [<keyId> <fingerprint>] | rotate-key | disconnect --yes';

function fingerprints(io: Io, s: Status) {
  io.out(
    `${bold('BautaBase’s key')} (OPALAVA shows this one):  ${s.bauta_key!.fingerprint_display}  ${dim(s.bauta_key!.key_id)}`,
  );
  for (const k of s.opalava_keys ?? [])
    io.out(
      `${bold('OPALAVA key')} ${k.key_id}:  ${k.fingerprint_display}  ${k.confirmed ? green('confirmed') : yellow('not confirmed')}`,
    );
}

export async function opalavaCommand(
  io: Io,
  t: Target,
  sub: string | undefined,
  args: string[],
  o: { name?: string; json?: boolean; yes?: boolean },
) {
  switch (sub) {
    case 'connect': {
      const [url, token] = args;
      if (!url || !token) throw new CliError(`Usage: ${USAGE}`);
      const s = await t.request<Status>('POST', '/admin/v1/opalava/connect', {
        url,
        enrollment_token: token,
        ...(o.name ? { name: o.name } : {}),
      });
      io.out(`${green('✓')} connected to ${bold(s.url!)} ${dim(`installation ${s.installation_id}`)}`);
      fingerprints(io, s);
      io.out(
        'Compare both fingerprints with OPALAVA’s screen, then run `bauta opalava confirm <keyId> <fingerprint>`. ' +
          'No decision is applied until you do.',
      );
      return s;
    }
    case undefined:
    case 'status': {
      const s = await t.request<Status>('GET', '/admin/v1/opalava');
      if (o.json) return io.out(JSON.stringify(s, null, 2));
      if (!s.connected)
        return io.out(dim('Not connected to OPALAVA. Connect with `bauta opalava connect <url> <token>`.'));
      io.out(
        `${bold('OPALAVA')} ${s.url}  ${s.status === 'active' ? green('active') : red(String(s.status))}  ${dim(s.installation_id ?? '')}`,
      );
      fingerprints(io, s);
      if (!s.confirmed) io.out(yellow('Fingerprints not confirmed yet: decisions are kept, never applied.'));
      io.out(
        `Automatic: ${s.auto_apply?.length ? s.auto_apply.join(', ') : dim('nothing (every decision waits for an admin)')}`,
      );
      const e = s.events!;
      const d = s.decisions!;
      for (const l of table(
        [
          [
            'Events',
            e.last_batch_at ? `batch ${e.last_batch_sequence} at ${e.last_batch_at}` : 'none sent yet',
            e.last_error ?? '',
          ],
          ['Decisions', d.last_poll_at ? `fetched at ${d.last_poll_at}` : 'not fetched yet', d.last_error ?? ''],
          ['Spool', `${s.spool!.rows} of ${s.spool!.max_rows} rows, ${s.spool!.dropped} dropped`, ''],
          [
            'Decisions by status',
            Object.entries(d.by_status)
              .map(([k, v]) => `${k} ${v}`)
              .join(', ') || '—',
            '',
          ],
          [
            'In force',
            Object.entries(s.restrictions ?? {})
              .map(([k, v]) => `${k} ${v}`)
              .join(', ') || '—',
            '',
          ],
        ],
        ['', 'State', 'Last error'],
      ))
        io.out(l);
      return s;
    }
    case 'confirm': {
      const [keyId, ...fp] = args;
      if (!keyId) {
        const s = await t.request<Status>('GET', '/admin/v1/opalava');
        if (!s.connected) throw new CliError('Not connected to OPALAVA');
        fingerprints(io, s);
        io.out('Check each OPALAVA fingerprint against OPALAVA’s own screen, then run:');
        for (const k of (s.opalava_keys ?? []).filter((x) => !x.confirmed))
          io.out(`  bauta opalava confirm ${k.key_id} "<the fingerprint OPALAVA shows>"`);
        return s;
      }
      if (!fp.length) throw new CliError('Give the fingerprint you read on OPALAVA’s screen, e.g. "5b7a 4f5d …"');
      const s = await t.request<Status>('POST', '/admin/v1/opalava/confirm', {
        keys: [{ keyId, fingerprint: fp.join(' ') }],
      });
      io.out(`${green('✓')} ${keyId} confirmed: decisions signed with it can now be applied.`);
      return s;
    }
    case 'rotate-key': {
      const r = await t.request<{ key_id: string; fingerprint_display: string; opalava_shows_same: boolean }>(
        'POST',
        '/admin/v1/opalava/rotate-key',
      );
      io.out(`${green('✓')} BautaBase now signs with ${bold(r.key_id)}: ${r.fingerprint_display}`);
      if (!r.opalava_shows_same) io.out(yellow('OPALAVA answered with another fingerprint: check its screen.'));
      return r;
    }
    case 'disconnect': {
      if (!o.yes)
        throw new CliError(
          'Disconnecting forgets the credential and OPALAVA’s keys, and lifts every restriction OPALAVA caused.',
          'Run again with --yes.',
        );
      const r = await t.request<{ told_opalava: boolean; lifted: number }>('POST', '/admin/v1/opalava/disconnect');
      io.out(`${green('✓')} disconnected; ${r.lifted} restriction${r.lifted === 1 ? '' : 's'} lifted`);
      if (!r.told_opalava) io.out(dim('OPALAVA could not be told: revoke the source there too.'));
      return r;
    }
    default:
      throw new CliError(`Usage: ${USAGE}`);
  }
}
