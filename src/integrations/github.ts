import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { SecretBox } from '../auth/mfa.js';
import type { Branches } from '../branches/service.js';
import { audit, requireService, type Ctx } from '../context.js';
import { applyMigrations, checksumOf, MIGRATION_NAME_RE, type MigrationFile } from '../db/migrate.js';
import { ApiError } from '../rest/query.js';

/**
 * A GitHub repository connected to the project (batch 9 theme 8), the way the CLI's CI workflow
 * does it but run by the server, from GitHub's webhooks:
 *
 *   - a pull request gets a preview branch (pr-<number>) with the pull request's migrations
 *     applied, refreshed on every push and deleted when the pull request closes;
 *   - a push to the production branch deploys its new migrations to main;
 *   - both report back to GitHub as commit statuses (bauta/preview, bauta/deploy).
 *
 * Events are answered at once and worked through one at a time, in the order they came.
 */

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const DIR_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const DOWN_RE = /^(\d{4,}_[a-z0-9_]+)\.down\.sql$/;

interface Conn {
  repo: string;
  token_enc: string;
  token_hint: string;
  webhook_secret_enc: string;
  production_branch: string;
  migrations_dir: string;
  preview_branches: boolean;
  deploy_on_merge: boolean;
  status_checks: boolean;
  private: boolean | null;
  hook_id: string | null;
  connected_at: string;
  connected_by: string | null;
  last_event_at: string | null;
}

/** Check GitHub's X-Hub-Signature-256 header: sha256=<hex hmac of the body>. */
export function githubSignatureOk(secret: string, body: string, header: unknown) {
  if (typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const got = Buffer.from(header.slice(7), 'hex');
  const want = createHmac('sha256', secret).update(body).digest();
  return got.length === want.length && timingSafeEqual(got, want);
}

const short = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class GitHubConnection {
  private box: SecretBox;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private ctx: Ctx,
    private branches: Branches,
  ) {
    this.box = new SecretBox(ctx.cfg.vaultKey, 'github-connection');
  }

  private async conn(): Promise<Conn | undefined> {
    return (await this.ctx.db.query<Conn>(`SELECT * FROM bauta.github_connection WHERE id = 1`)).rows[0];
  }

  private async need() {
    const c = await this.conn();
    if (!c) throw new ApiError(404, 'No GitHub repository is connected', 'not_connected');
    return c;
  }

  /** One GitHub API call. `raw` returns the body as text (file contents). */
  async gh(token: string, method: string, path: string, body?: unknown, raw = false): Promise<any> {
    const res = await fetch(`${this.ctx.cfg.githubApiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'Bauta-GitHub/1',
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    }).catch((e: Error) => {
      throw new ApiError(502, `GitHub could not be reached: ${e.message}`, 'github_unreachable');
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { message?: string };
      throw new ApiError(
        res.status === 401 ? 400 : res.status === 404 ? 404 : 502,
        `GitHub refused ${method} ${path.split('?')[0]}: ${err.message ?? `HTTP ${res.status}`}`,
        res.status === 401 ? 'github_token_invalid' : res.status === 404 ? 'github_not_found' : 'github_error',
      );
    }
    if (res.status === 204) return null;
    return raw ? res.text() : res.json();
  }

  private webhookUrl() {
    return `${this.ctx.cfg.auth.externalUrl.replace(/\/+$/, '')}/github/v1/webhook`;
  }

  private studioUrl(hash: string) {
    return `${this.ctx.cfg.auth.externalUrl.replace(/\/+$/, '')}/studio/#/${hash}`;
  }

  async status() {
    const c = await this.conn();
    if (!c) return { connected: false, webhook_url: this.webhookUrl() };
    const runs = (
      await this.ctx.db.query(
        `SELECT id, kind, ref, sha, pull_request, title, status, detail, started_at, finished_at
           FROM bauta.github_runs ORDER BY id DESC LIMIT 30`,
      )
    ).rows;
    const previews = (await this.branches.list())
      .filter((b) => /^pr-\d+$/.test(b.name))
      .map((b) => ({ name: b.name, pull_request: Number(b.name.slice(3)), created_at: b.created_at }));
    return {
      connected: true,
      repo: c.repo,
      repo_url: `https://github.com/${c.repo}`,
      private: c.private,
      token_hint: c.token_hint,
      production_branch: c.production_branch,
      migrations_dir: c.migrations_dir,
      preview_branches: c.preview_branches,
      deploy_on_merge: c.deploy_on_merge,
      status_checks: c.status_checks,
      webhook_url: this.webhookUrl(),
      webhook_created: !!c.hook_id,
      connected_at: c.connected_at,
      connected_by: c.connected_by,
      last_event_at: c.last_event_at,
      previews,
      runs,
    };
  }

  private options(input: Record<string, unknown>, current?: Conn) {
    const pick = <T>(k: string, ok: (v: unknown) => boolean, msg: string, def: T): T => {
      if (input[k] === undefined) return def;
      if (!ok(input[k])) throw new ApiError(400, msg);
      return input[k] as T;
    };
    const dir = pick<string>(
      'migrations_dir',
      (v) => typeof v === 'string' && DIR_RE.test(v) && !v.split('/').includes('..'),
      'migrations_dir: a folder in the repository, e.g. bauta/migrations',
      current?.migrations_dir ?? 'bauta/migrations',
    ).replace(/^\/+|\/+$/g, '');
    return {
      production_branch: pick<string>(
        'production_branch',
        (v) => typeof v === 'string' && REF_RE.test(v),
        'production_branch: a branch name',
        current?.production_branch ?? '',
      ),
      migrations_dir: dir,
      preview_branches: pick(
        'preview_branches',
        (v) => typeof v === 'boolean',
        'preview_branches: true or false',
        current?.preview_branches ?? true,
      ),
      deploy_on_merge: pick(
        'deploy_on_merge',
        (v) => typeof v === 'boolean',
        'deploy_on_merge: true or false',
        current?.deploy_on_merge ?? true,
      ),
      status_checks: pick(
        'status_checks',
        (v) => typeof v === 'boolean',
        'status_checks: true or false',
        current?.status_checks ?? true,
      ),
    };
  }

  /**
   * Connect a repository: the token is checked against it, a webhook secret is made, and
   * (with `create_webhook`) the webhook is added in GitHub.
   */
  async connect(input: Record<string, unknown>, by: string) {
    if (await this.conn()) throw new ApiError(409, 'A repository is already connected; disconnect it first', 'exists');
    if (typeof input.repo !== 'string' || !REPO_RE.test(input.repo.trim()))
      throw new ApiError(400, 'repo: owner/name, e.g. acme/shop');
    if (typeof input.token !== 'string' || input.token.trim().length < 20 || /\s/.test(input.token.trim()))
      throw new ApiError(400, 'token: a GitHub token with access to the repository', 'invalid_token');
    const repo = input.repo.trim();
    const token = input.token.trim();
    const info = await this.gh(token, 'GET', `/repos/${repo}`);
    const opts = this.options(input);
    if (!opts.production_branch) opts.production_branch = info.default_branch ?? 'main';
    const secret = randomBytes(32).toString('hex');
    let hookId: number | null = null;
    if (input.create_webhook === true) hookId = await this.createHook(token, repo, secret);
    await this.ctx.db.query(
      `INSERT INTO bauta.github_connection (id, repo, token_enc, token_hint, webhook_secret_enc, production_branch,
         migrations_dir, preview_branches, deploy_on_merge, status_checks, private, hook_id, connected_by)
       VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        info.full_name ?? repo,
        this.box.seal(Buffer.from(token)),
        `${token.slice(0, 4)}…${token.slice(-4)}`,
        this.box.seal(Buffer.from(secret)),
        opts.production_branch,
        opts.migrations_dir,
        opts.preview_branches,
        opts.deploy_on_merge,
        opts.status_checks,
        typeof info.private === 'boolean' ? info.private : null,
        hookId,
        by,
      ],
    );
    return { ...(await this.status()), webhook_secret: hookId ? undefined : secret };
  }

  private async createHook(token: string, repo: string, secret: string) {
    const hook = await this.gh(token, 'POST', `/repos/${repo}/hooks`, {
      name: 'web',
      active: true,
      events: ['pull_request', 'push'],
      config: { url: this.webhookUrl(), content_type: 'json', secret, insecure_ssl: '0' },
    });
    return typeof hook?.id === 'number' ? hook.id : null;
  }

  async update(input: Record<string, unknown>) {
    const c = await this.need();
    const opts = this.options(input, c);
    if (input.token !== undefined) {
      if (typeof input.token !== 'string' || input.token.trim().length < 20)
        throw new ApiError(400, 'token: a GitHub token with access to the repository', 'invalid_token');
      await this.gh(input.token.trim(), 'GET', `/repos/${c.repo}`);
      await this.ctx.db.query(`UPDATE bauta.github_connection SET token_enc = $1, token_hint = $2`, [
        this.box.seal(Buffer.from(input.token.trim())),
        `${input.token.trim().slice(0, 4)}…${input.token.trim().slice(-4)}`,
      ]);
    }
    await this.ctx.db.query(
      `UPDATE bauta.github_connection SET production_branch = $1, migrations_dir = $2, preview_branches = $3,
              deploy_on_merge = $4, status_checks = $5`,
      [opts.production_branch, opts.migrations_dir, opts.preview_branches, opts.deploy_on_merge, opts.status_checks],
    );
    return this.status();
  }

  /** The webhook secret, to paste into GitHub when the webhook is added by hand. */
  async webhookSecret() {
    const c = await this.need();
    return { webhook_url: this.webhookUrl(), secret: this.box.open(c.webhook_secret_enc).toString('utf8') };
  }

  /** Make a new webhook secret (and update the webhook in GitHub when BautaBase created it). */
  async rotateSecret() {
    const c = await this.need();
    const secret = randomBytes(32).toString('hex');
    if (c.hook_id)
      await this.gh(this.token(c), 'PATCH', `/repos/${c.repo}/hooks/${c.hook_id}`, {
        config: { url: this.webhookUrl(), content_type: 'json', secret, insecure_ssl: '0' },
      });
    await this.ctx.db.query(`UPDATE bauta.github_connection SET webhook_secret_enc = $1`, [
      this.box.seal(Buffer.from(secret)),
    ]);
    return { webhook_url: this.webhookUrl(), secret, updated_in_github: !!c.hook_id };
  }

  async disconnect() {
    const c = await this.need();
    await this.queue.catch(() => {});
    if (c.hook_id) await this.gh(this.token(c), 'DELETE', `/repos/${c.repo}/hooks/${c.hook_id}`).catch(() => {});
    await this.ctx.db.query(`DELETE FROM bauta.github_connection WHERE id = 1`);
    return { disconnected: c.repo, webhook_removed: !!c.hook_id };
  }

  private token(c: Conn) {
    return this.box.open(c.token_enc).toString('utf8');
  }

  /** The migration files of the repository at one commit (and their .down.sql files). */
  async migrationsAt(c: Conn, sha: string): Promise<(MigrationFile & { down?: string })[]> {
    const token = this.token(c);
    let listing: { name: string; path: string; type: string }[];
    try {
      listing = await this.gh(
        token,
        'GET',
        `/repos/${c.repo}/contents/${c.migrations_dir}?ref=${encodeURIComponent(sha)}`,
      );
    } catch (e) {
      if ((e as ApiError).code === 'github_not_found') return [];
      throw e;
    }
    if (!Array.isArray(listing))
      throw new ApiError(502, `${c.migrations_dir} is not a folder in ${c.repo}`, 'not_a_folder');
    const ups = listing.filter((f) => f.type === 'file' && MIGRATION_NAME_RE.test(f.name));
    const downs = new Map(
      listing
        .filter((f) => f.type === 'file' && DOWN_RE.test(f.name))
        .map((f) => [`${DOWN_RE.exec(f.name)![1]}.sql`, f.path]),
    );
    if (ups.length > 500) throw new ApiError(413, 'More than 500 migrations in the folder', 'too_many');
    const read = (p: string) =>
      this.gh(
        token,
        'GET',
        `/repos/${c.repo}/contents/${p}?ref=${encodeURIComponent(sha)}`,
        undefined,
        true,
      ) as Promise<string>;
    const out: (MigrationFile & { down?: string })[] = [];
    for (const f of ups.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const sql = await read(f.path);
      const down = downs.get(f.name);
      out.push({ name: f.name, sql, checksum: checksumOf(sql), ...(down ? { down: await read(down) } : {}) });
    }
    return out;
  }

  private async commitStatus(
    c: Conn,
    sha: string,
    context: string,
    state: string,
    description: string,
    target: string,
  ) {
    if (!c.status_checks || !/^[0-9a-f]{40}$/.test(sha)) return;
    await this.gh(this.token(c), 'POST', `/repos/${c.repo}/statuses/${sha}`, {
      state,
      context,
      description: short(description),
      target_url: target,
    }).catch((e) => this.log('warn', `commit status for ${sha.slice(0, 7)} not posted: ${(e as Error).message}`));
  }

  private log(level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) {
    this.ctx.telemetry?.log({ service: 'github', level, event: 'github.run', message, ...(data && { data }) });
  }

  private async startRun(
    kind: string,
    delivery: string | null,
    fields: { ref?: string; sha?: string; pr?: number; title?: string },
  ) {
    const r = await this.ctx.db.query(
      `INSERT INTO bauta.github_runs (kind, delivery, ref, sha, pull_request, title, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'queued') ON CONFLICT (delivery) WHERE delivery IS NOT NULL DO NOTHING RETURNING id`,
      [
        kind,
        delivery,
        fields.ref ?? null,
        fields.sha ?? null,
        fields.pr ?? null,
        fields.title ? short(fields.title, 200) : null,
      ],
    );
    return r.rows[0]?.id as string | undefined;
  }

  private finish(id: string, status: string, detail: Record<string, unknown>) {
    return this.ctx.db.query(
      `UPDATE bauta.github_runs SET status = $2, detail = $3, finished_at = now() WHERE id = $1`,
      [id, status, JSON.stringify(detail)],
    );
  }

  /** One signed webhook delivery: recorded now, worked through in order. */
  async webhook(raw: string, headers: Record<string, unknown>) {
    const c = await this.conn();
    if (!c) throw new ApiError(404, 'No GitHub repository is connected', 'not_connected');
    if (!githubSignatureOk(this.box.open(c.webhook_secret_enc).toString('utf8'), raw, headers['x-hub-signature-256']))
      throw new ApiError(401, 'The X-Hub-Signature-256 header is missing or wrong', 'invalid_signature');
    let ev: Record<string, any>;
    try {
      ev = JSON.parse(raw);
    } catch {
      throw new ApiError(400, 'The body is not JSON', 'invalid_json');
    }
    const type = String(headers['x-github-event'] ?? '');
    const delivery = typeof headers['x-github-delivery'] === 'string' ? headers['x-github-delivery'] : null;
    await this.ctx.db.query(`UPDATE bauta.github_connection SET last_event_at = now()`);
    if (ev.repository?.full_name && String(ev.repository.full_name).toLowerCase() !== c.repo.toLowerCase())
      return { received: true, ignored: 'another repository' };
    if (type === 'ping') {
      const id = await this.startRun('ping', delivery, { title: 'Webhook connected' });
      if (id) await this.finish(id, 'success', { zen: ev.zen ?? null });
      return { received: true };
    }
    if (type === 'pull_request') {
      const pr = ev.pull_request ?? {};
      const n = Number(ev.number ?? pr.number);
      if (!Number.isInteger(n) || n <= 0) throw new ApiError(400, 'No pull request number', 'invalid_event');
      if (['opened', 'reopened', 'synchronize', 'ready_for_review'].includes(ev.action)) {
        if (!c.preview_branches) return { received: true, ignored: 'preview branches are off' };
        if (pr.head?.repo?.full_name && String(pr.head.repo.full_name).toLowerCase() !== c.repo.toLowerCase())
          return { received: true, ignored: 'pull requests from forks get no preview branch' };
        const sha = String(pr.head?.sha ?? '');
        const id = await this.startRun('preview', delivery, { ref: pr.head?.ref, sha, pr: n, title: pr.title });
        if (!id) return { received: true, duplicate: true };
        this.enqueue(() => this.preview(id, n, sha));
        return { received: true, queued: Number(id) };
      }
      if (ev.action === 'closed') {
        const id = await this.startRun('cleanup', delivery, {
          ref: pr.head?.ref,
          sha: pr.head?.sha,
          pr: n,
          title: pr.title,
        });
        if (!id) return { received: true, duplicate: true };
        this.enqueue(() => this.cleanup(id, n, pr.merged === true));
        return { received: true, queued: Number(id) };
      }
      return { received: true, ignored: `pull_request ${ev.action}` };
    }
    if (type === 'push') {
      if (ev.ref !== `refs/heads/${c.production_branch}`)
        return { received: true, ignored: 'not the production branch' };
      if (!c.deploy_on_merge) return { received: true, ignored: 'deploys on merge are off' };
      if (ev.deleted || !ev.after || /^0+$/.test(ev.after)) return { received: true, ignored: 'branch deleted' };
      const id = await this.startRun('deploy', delivery, {
        ref: c.production_branch,
        sha: ev.after,
        title: ev.head_commit?.message?.split('\n')[0],
      });
      if (!id) return { received: true, duplicate: true };
      this.enqueue(() => this.deploy(id, String(ev.after)));
      return { received: true, queued: Number(id) };
    }
    return { received: true, ignored: type || 'unknown event' };
  }

  private enqueue(job: () => Promise<unknown>) {
    this.queue = this.queue.then(job).catch((e) => this.log('error', (e as Error).message));
  }

  /** Wait until every queued event is handled (tests, shutdown). */
  async idle() {
    let q: Promise<unknown>;
    do {
      q = this.queue;
      await q.catch(() => {});
    } while (q !== this.queue);
  }

  /** The pull request's preview branch, made if needed, with its migrations applied. */
  private async preview(id: string, n: number, sha: string) {
    const c = await this.conn();
    if (!c) return this.finish(id, 'skipped', { reason: 'disconnected' });
    const name = `pr-${n}`;
    const target = this.studioUrl(`branches/${name}`);
    await this.ctx.db.query(`UPDATE bauta.github_runs SET status = 'running' WHERE id = $1`, [id]);
    await this.commitStatus(c, sha, 'bauta/preview', 'pending', `Preparing the preview branch ${name}`, target);
    try {
      const exists = (await this.branches.list()).some((b) => b.name === name);
      if (!exists) await this.branches.create(name, { createdBy: `github:${c.repo}#${n}` });
      const files = await this.migrationsAt(c, sha);
      const r = await this.branches.applyOn(name, files, `github:${c.repo}#${n}`);
      const applied = r.applied.map((m) => m.name);
      await this.finish(id, 'success', { branch: name, created: !exists, applied, unchanged: r.unchanged });
      await this.commitStatus(
        c,
        sha,
        'bauta/preview',
        'success',
        applied.length ? `${name}: applied ${applied.length} migration(s)` : `${name}: migrations up to date`,
        target,
      );
      this.log('info', `preview ${name} for ${sha.slice(0, 7)}: ${applied.length} applied`, { pull_request: n });
    } catch (e) {
      const message = (e as Error).message;
      await this.finish(id, 'failure', { branch: name, error: message });
      await this.commitStatus(c, sha, 'bauta/preview', 'failure', message, target);
      this.log('warn', `preview ${name} failed: ${message}`, { pull_request: n });
    }
  }

  private async cleanup(id: string, n: number, merged: boolean) {
    const name = `pr-${n}`;
    const exists = (await this.branches.list()).some((b) => b.name === name);
    if (!exists) return this.finish(id, 'skipped', { branch: name, reason: 'no preview branch' });
    await this.branches.remove(name);
    await this.finish(id, 'success', { branch: name, deleted: true, merged });
  }

  /** Apply the production branch's new migrations to main. */
  private async deploy(id: string, sha: string) {
    const c = await this.conn();
    if (!c) return this.finish(id, 'skipped', { reason: 'disconnected' });
    const target = this.studioUrl('integrations/github');
    await this.ctx.db.query(`UPDATE bauta.github_runs SET status = 'running' WHERE id = $1`, [id]);
    await this.commitStatus(c, sha, 'bauta/deploy', 'pending', 'Applying migrations', target);
    try {
      const files = await this.migrationsAt(c, sha);
      const r = await applyMigrations(this.ctx.db.pool, [{ source: 'app', files }], {
        appliedBy: `github:${c.repo}@${sha.slice(0, 7)}`,
      });
      const applied = r.applied.map((m) => m.name);
      if (applied.length) await this.ctx.schema.load();
      await this.finish(id, 'success', { applied, unchanged: r.unchanged });
      await this.commitStatus(
        c,
        sha,
        'bauta/deploy',
        'success',
        applied.length ? `Applied ${applied.length} migration(s) to the database` : 'Database already up to date',
        target,
      );
      this.log('info', `deploy ${sha.slice(0, 7)}: ${applied.length} applied`, { applied });
    } catch (e) {
      const message = (e as Error).message;
      await this.finish(id, 'failure', { error: message });
      await this.commitStatus(c, sha, 'bauta/deploy', 'failure', message, target);
      this.log('error', `deploy ${sha.slice(0, 7)} failed: ${message}`);
    }
  }

  /** Deploy the production branch's head now, without waiting for a push. */
  async deployNow() {
    const c = await this.need();
    const ref = await this.gh(
      this.token(c),
      'GET',
      `/repos/${c.repo}/commits/${encodeURIComponent(c.production_branch)}`,
    );
    const sha = String(ref?.sha ?? '');
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new ApiError(502, 'GitHub returned no commit for the production branch');
    const id = (await this.startRun('deploy', null, { ref: c.production_branch, sha, title: 'Deploy from Studio' }))!;
    this.enqueue(() => this.deploy(id, sha));
    return { queued: Number(id), sha };
  }
}

export function githubRoutes(app: FastifyInstance, ctx: Ctx, gh: GitHubConnection) {
  const who = (c: { actor?: unknown; sub?: unknown; role: string }) => String(c.actor ?? c.sub ?? c.role);
  const base = '/admin/v1/integrations/github';

  app.get(base, async (req) => {
    await requireService(ctx, req);
    return gh.status();
  });

  app.post(base, async (req, reply) => {
    const admin = await requireService(ctx, req);
    const r = await gh.connect((req.body ?? {}) as Record<string, unknown>, who(admin));
    await audit(ctx, req, admin, 'github.connect', r.repo ?? null, {
      production_branch: r.production_branch,
      webhook_created: r.webhook_created,
    });
    return reply.code(201).send(r);
  });

  app.patch(base, async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const r = await gh.update(b);
    await audit(ctx, req, admin, 'github.update', r.repo ?? null, { keys: Object.keys(b) });
    return r;
  });

  app.get(`${base}/webhook-secret`, async (req) => {
    const admin = await requireService(ctx, req);
    const r = await gh.webhookSecret();
    await audit(ctx, req, admin, 'github.webhook_secret_viewed', null);
    return r;
  });

  app.post(`${base}/webhook-secret`, async (req) => {
    const admin = await requireService(ctx, req);
    const r = await gh.rotateSecret();
    await audit(ctx, req, admin, 'github.webhook_secret_rotated', null, { updated_in_github: r.updated_in_github });
    return r;
  });

  app.post(`${base}/deploy`, async (req, reply) => {
    const admin = await requireService(ctx, req);
    const r = await gh.deployNow();
    await audit(ctx, req, admin, 'github.deploy', r.sha);
    return reply.code(202).send(r);
  });

  app.delete(base, async (req) => {
    const admin = await requireService(ctx, req);
    const r = await gh.disconnect();
    await audit(ctx, req, admin, 'github.disconnect', r.disconnected);
    return r;
  });

  void app.register(async (scope) => {
    // The signature covers the exact bytes GitHub sent: keep the body as text.
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'string', bodyLimit: 2 * 1024 * 1024 },
      (_r, body, done) => done(null, body),
    );
    scope.post('/github/v1/webhook', async (req, reply) => {
      const r = await gh.webhook(typeof req.body === 'string' ? req.body : '', req.headers as Record<string, unknown>);
      return reply.code('queued' in r ? 202 : 200).send(r);
    });
  });
}
