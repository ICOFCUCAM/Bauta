import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply } from 'fastify';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

/**
 * Studio holds the service_role key, so its pages are locked down: scripts
 * only from this origin (no inline code, no eval), no framing, no plugins,
 * no third-party connections.
 */
export const STUDIO_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  // Only for the email template preview, which is served with its own narrow policy.
  "frame-src 'self'",
  "frame-ancestors 'none'",
].join('; ');

const SAFE_NAME = /^[a-z0-9_-]+(\/[a-z0-9_-]+)*\.(js|css|svg|woff2)$/;

export function studioDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'studio');
}

export function studioRoutes(app: FastifyInstance) {
  const root = studioDir();

  async function send(reply: FastifyReply, rel: string) {
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep)) return reply.code(404).send({ error: 'not_found', message: 'Not found' });
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      return reply.code(404).send({ error: 'not_found', message: 'Not found' });
    }
    return reply
      .header('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream')
      .header('Content-Security-Policy', STUDIO_CSP)
      .header('Cache-Control', 'no-store')
      .header('Cross-Origin-Opener-Policy', 'same-origin')
      .header('Cross-Origin-Resource-Policy', 'same-origin')
      .header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()')
      .send(body);
  }

  app.get('/studio', async (_req, reply) => reply.redirect('/studio/', 302));
  app.get('/studio/', async (_req, reply) => send(reply, 'index.html'));
  app.get('/studio/*', async (req, reply) => {
    const rel = (req.params as { '*': string })['*'];
    if (!SAFE_NAME.test(rel)) return reply.code(404).send({ error: 'not_found', message: 'Not found' });
    return send(reply, rel);
  });
}
