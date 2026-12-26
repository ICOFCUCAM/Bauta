import { hostname } from 'node:os';
import { bold, CliError, dim, green, type Io } from './out.js';
import { findProject, saveToken, writeLink } from './project.js';

/**
 * `bauta login --url <project>` (batch 9 theme 6): sign the CLI in through Studio instead of
 * pasting a token. The CLI shows a short code; a member opens Studio, checks the code, chooses the
 * token's permissions and approves; the CLI collects the token and keeps it in the user config
 * folder. Inside a BautaBase project the repository is linked too.
 */
export async function login(
  io: Io,
  url: string,
  opts: { name?: string; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ token: string; member: string | null }> {
  const http = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = url.replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) throw new CliError('The URL must start with https:// (or http:// for local tests)');
  const post = async (path: string, body: unknown) => {
    let res: Response;
    try {
      res = await http(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new CliError(`Cannot reach ${base}: ${(e as Error).message}`, 'Check the URL and your network.');
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, data };
  };

  const start = await post('/admin/v1/cli/device', { client_name: opts.name ?? `CLI on ${hostname()}`.slice(0, 80) });
  if (start.status !== 201)
    throw new CliError(
      String(start.data.message ?? start.data.error ?? `The server answered ${start.status}`),
      start.status === 404 ? 'This server is older than `bauta login`: use `bauta link --token` instead.' : undefined,
    );
  const d = start.data as {
    device_code: string;
    user_code: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
  };
  io.out(`Open ${bold(d.verification_uri_complete)}`);
  io.out(`and check that Studio shows the code ${bold(d.user_code)}. Then choose what the CLI may do and approve.`);
  io.out(dim('Waiting for approval… (Ctrl+C to stop)'));

  let interval = Math.max(1, d.interval) * 1000;
  const deadline = Date.now() + d.expires_in * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    const r = await post('/admin/v1/cli/device/token', { device_code: d.device_code });
    if (r.status === 200) {
      const token = String(r.data.access_token);
      const member = (r.data.member as string | undefined) ?? null;
      await saveToken(base, token);
      let linked = false;
      try {
        await writeLink(await findProject(), { url: base });
        linked = true;
      } catch {
        /* not inside a BautaBase project: the token is still saved for this URL */
      }
      io.out(green(`Signed in to ${base}${member ? ` as ${member}` : ''}.`));
      io.out(dim(`Permissions: ${String(r.data.scope ?? '')}`));
      io.out(dim(`The token expires ${String(r.data.expires_at ?? '')}. It is stored in your user config folder.`));
      if (linked) io.out(dim('This repository is linked: add --remote to commands to act on the project.'));
      else io.out(dim(`In a project folder, \`bauta link --url ${base}\` links it with this token.`));
      return { token, member };
    }
    const error = String(r.data.error ?? '');
    if (error === 'authorization_pending') continue;
    if (error === 'slow_down') {
      interval += 5000;
      continue;
    }
    if (error === 'access_denied') throw new CliError('The sign-in was denied in Studio.');
    if (error === 'expired_token') break;
    throw new CliError(String(r.data.error_description ?? r.data.message ?? `The server answered ${r.status}`));
  }
  throw new CliError('The sign-in code expired before it was approved.', 'Run `bauta login` again.');
}
