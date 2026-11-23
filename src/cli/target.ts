import { Jwt } from '../auth/jwt.js';
import { CliError } from './out.js';
import { localApiUrl, readLink, readToken, type Project } from './project.js';

/**
 * Where an API command acts: the local stack (with the local service key), or the linked remote
 * project (with an access token from `stopalava link` or STOPALAVA_TOKEN).
 */
export interface Target {
  kind: 'local' | 'remote';
  url: string;
  key: string;
  request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
}

export async function resolveTarget(p: Project, remote: boolean): Promise<Target> {
  let url: string;
  let key: string;
  if (remote) {
    const link = process.env.STOPALAVA_URL ? { url: process.env.STOPALAVA_URL } : await readLink(p);
    if (!link?.url)
      throw new CliError('This project is not linked to a remote project.', 'Run `stopalava link --url <url>`.');
    url = link.url.replace(/\/+$/, '');
    const token = await readToken(url);
    if (!token)
      throw new CliError(`No access token for ${url}.`, 'Run `stopalava link` again, or set STOPALAVA_TOKEN.');
    key = token;
  } else {
    const secret = p.env.STOPALAVA_JWT_SECRET;
    if (!secret)
      throw new CliError('STOPALAVA_JWT_SECRET is missing from stopalava/.env', 'Run `stopalava init` again.');
    url = localApiUrl(p);
    key = await new Jwt(secret, 3600).serviceKey;
  }
  return {
    kind: remote ? 'remote' : 'local',
    url,
    key,
    request: (method, path, body) => apiRequest(url, key, method, path, body, remote),
  };
}

export async function apiRequest<T>(
  base: string,
  key: string,
  method: string,
  path: string,
  body?: unknown,
  remote = true,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(base + path, {
      method,
      headers: { apikey: key, ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (e) {
    throw new CliError(
      `Cannot reach ${base}: ${(e as Error).cause ? String((e as { cause: Error }).cause.message) : (e as Error).message}`,
      remote ? 'Check the URL and your network.' : 'Is the local stack running? Start it with `stopalava start`.',
    );
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const d = (data ?? {}) as { message?: string; error?: string };
    const hint =
      res.status === 401
        ? 'The token is invalid, expired or revoked: run `stopalava link` with a new one.'
        : res.status === 403 && d.error === 'insufficient_permission'
          ? 'Create a token with this permission in Studio → Access.'
          : undefined;
    throw new CliError(`${method} ${path} failed (${res.status}): ${d.message ?? res.statusText}`, hint);
  }
  return data as T;
}
