import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { VERSION } from '../version.js';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
};

/** The homepage is static: its own scripts, styles and fonts only, nothing else. */
export const SITE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SAFE_NAME = /^[a-z0-9_-]+(\/[a-z0-9_-]+)*\.(js|css|svg|woff2|webp)$/;

export function siteDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'site');
}

/**
 * Render the homepage for this server: links to Studio and the status page appear only when
 * those are turned on, so the page never points at something that isn't there.
 */
export function renderHomepage(html: string, opts: { studio: boolean; statusPage: boolean }): string {
  const strip = (s: string, tag: string, keep: boolean) =>
    s.replace(new RegExp(`<!--${tag}-->([\\s\\S]*?)<!--/${tag}-->`, 'g'), keep ? '$1' : '');
  return strip(strip(html, 'studio', opts.studio), 'status', opts.statusPage).replace(
    '<span data-version>Stopalava</span>',
    `<span data-version>Stopalava ${VERSION}</span>`,
  );
}

export function siteRoutes(app: FastifyInstance, opts: { studio: boolean; statusPage: boolean }) {
  const root = siteDir();
  let page: Promise<string> | undefined;

  const headers = (reply: FastifyReply, type: string, cache: string) =>
    reply
      .header('Content-Type', type)
      .header('Content-Security-Policy', SITE_CSP)
      .header('Cache-Control', cache)
      .header('Cross-Origin-Opener-Policy', 'same-origin')
      .header('Cross-Origin-Resource-Policy', 'same-origin')
      .header('Referrer-Policy', 'strict-origin-when-cross-origin')
      .header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');

  app.get('/', async (_req, reply) => {
    page ??= readFile(path.join(root, 'index.html'), 'utf8').then((html) => renderHomepage(html, opts));
    try {
      return headers(reply, TYPES['.html'], 'no-cache').send(await page);
    } catch {
      page = undefined;
      return reply.code(404).send({ error: 'not_found', message: 'Not found' });
    }
  });
  app.get('/site/*', async (req, reply) => {
    const rel = (req.params as { '*': string })['*'];
    if (!SAFE_NAME.test(rel)) return reply.code(404).send({ error: 'not_found', message: 'Not found' });
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep)) return reply.code(404).send({ error: 'not_found', message: 'Not found' });
    try {
      const body = await readFile(file);
      const cache = /^(fonts|shots)\//.test(rel) ? 'public, max-age=86400' : 'public, max-age=300';
      return headers(reply, TYPES[path.extname(file)] ?? 'application/octet-stream', cache).send(body);
    } catch {
      return reply.code(404).send({ error: 'not_found', message: 'Not found' });
    }
  });
}
