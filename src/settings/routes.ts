import { allowlist } from '../net/allowlist.js';
import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { ALL_SECTIONS, SETTING_BY_KEY, SETTINGS, decodeSetting, effectiveValue, encodeSetting } from './catalog.js';
import type { SettingsStore } from './store.js';
import type { Coordinator } from '../coordination.js';

/** Runtime settings: read and change them (Studio's settings pages use these). */
export function settingsRoutes(app: FastifyInstance, ctx: Ctx, store: SettingsStore, coordinator: Coordinator) {
  const describe = (prefix?: string) =>
    ALL_SECTIONS.filter((s) => !prefix || s.id === prefix || s.id.startsWith(`${prefix}.`)).map((section) => ({
      ...section,
      settings: SETTINGS.filter((d) => d.section === section.id).map((d) => {
        const st = store.state(d.key);
        const secret = d.type === 'secret';
        const value = secret
          ? null
          : st.override
            ? decodeSetting(d, st.override.value)
            : (effectiveValue(d, ctx.cfg) ?? decodeSetting(d, envValue(d.key)) ?? null);
        return {
          key: d.key,
          label: d.label,
          help: d.help ?? null,
          type: d.type,
          options: d.options ?? null,
          min: d.min ?? null,
          max: d.max ?? null,
          unit: d.unit ?? null,
          placeholder: d.placeholder ?? null,
          restart: Boolean(d.restart),
          value,
          /** Secrets: whether a value is set, from either source. */
          is_set: secret ? Boolean(st.override?.value || envValue(d.key)) : value !== null && value !== '',
          source: st.override ? 'stored' : st.fromEnv ? 'environment' : 'default',
          updated_at: st.override?.updated_at ?? null,
          updated_by: st.override?.updated_by ?? null,
          pending_restart: st.pendingRestart,
        };
      }),
    }));
  const envValue = (key: string) => {
    const env = (ctx.cfg as { envSource?: NodeJS.ProcessEnv }).envSource ?? process.env;
    return env[key] || undefined;
  };

  app.get('/admin/v1/settings', async (req) => {
    await requireService(ctx, req);
    const section = (req.query as { section?: string }).section;
    return { editable: store.editable, sections: describe(section) };
  });

  app.patch('/admin/v1/settings', async (req) => {
    const claims = await requireService(ctx, req);
    if (!store.editable)
      throw new ApiError(
        409,
        'Settings are managed in the environment on this installation (SETTINGS_EDITABLE=false)',
        'settings_locked',
      );
    const body = (req.body ?? {}) as { values?: Record<string, unknown> };
    if (!body.values || typeof body.values !== 'object' || Array.isArray(body.values))
      throw new ApiError(400, 'Send {"values": {"SETTING": value}}; null returns a setting to its environment value');
    const changes: Record<string, string | null> = {};
    for (const [key, v] of Object.entries(body.values)) {
      const def = SETTING_BY_KEY.get(key);
      if (!def) throw new ApiError(400, `Unknown setting: ${key}`, 'unknown_setting');
      try {
        changes[key] = v === null ? null : encodeSetting(def, v);
      } catch (e) {
        throw new ApiError(400, (e as Error).message, 'invalid_setting');
      }
    }
    if (!Object.keys(changes).length) throw new ApiError(400, 'No settings to change');
    // Network restrictions: refuse an allowlist that would shut out the person changing it.
    if (typeof changes.NETWORK_ALLOWLIST === 'string') {
      const entries = changes.NETWORK_ALLOWLIST.split(/[\n,]/)
        .map((x) => x.trim())
        .filter(Boolean);
      if (entries.length && !allowlist(entries).allows(req.ip))
        throw new ApiError(
          422,
          `This list doesn't include your own address (${req.ip}); add it first so you are not locked out`,
          'would_lock_out',
        );
    }
    // Revoking the legacy secret for user tokens: only once a signing key signs them instead.
    if (changes.AUTH_LEGACY_SECRET_USER_TOKENS === 'false' && !ctx.auth.keys.signer())
      throw new ApiError(
        422,
        'User tokens are still signed with the legacy JWT secret: create a signing key and use it for signing first (Authentication → Signing keys)',
        'no_signing_key',
      );
    // Require TLS: only while this connection is encrypted, or the next start would fail.
    if (changes.DATABASE_REQUIRE_TLS === 'true') {
      const mine = await ctx.db.query(`SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`);
      if (!mine.rows[0]?.ssl)
        throw new ApiError(
          422,
          'BautaBase’s database connection is not encrypted, so it could not start again: add sslmode=require (or verify-full) to DATABASE_URL and turn ssl on in PostgreSQL first',
          'would_break_startup',
        );
    }
    const problems = store.check(changes);
    if (problems.length)
      throw new ApiError(422, `These settings don't work together: ${problems.join('; ')}`, 'invalid_settings');
    const actor = req.adminActor?.label ?? String(claims.actor ?? claims.sub ?? claims.role);
    await store.save(changes, actor);
    await coordinator.publish({ type: 'settings' });
    await audit(ctx, req, claims, 'settings.update', null, {
      keys: Object.keys(changes),
      // Values, except secrets: those are only recorded as changed.
      values: Object.fromEntries(
        Object.entries(changes).map(([k, v]) => [
          k,
          SETTING_BY_KEY.get(k)!.type === 'secret' && v !== null ? '(secret)' : v,
        ]),
      ),
    });
    const restart = Object.keys(changes).filter((k) => store.state(k).pendingRestart);
    const sections = [...new Set(Object.keys(changes).map((k) => SETTING_BY_KEY.get(k)!.section))];
    return {
      restart_required: restart,
      sections: ALL_SECTIONS.filter((s) => sections.includes(s.id)).flatMap((s) => describe(s.id)),
    };
  });

  /** The value in effect for a non-secret setting, as Studio shows it. */
  const current = (key: string) => {
    const d = SETTING_BY_KEY.get(key)!;
    const st = store.state(key);
    return st.override
      ? decodeSetting(d, st.override.value)
      : (effectiveValue(d, ctx.cfg) ?? decodeSetting(d, envValue(d.key)) ?? null);
  };
  /** Canonical text of a value, so [a, b] and "a,b" compare equal; null for "not set". */
  const canonical = (key: string, v: unknown) => {
    if (v === null || v === undefined || v === '') return null;
    try {
      return encodeSetting(SETTING_BY_KEY.get(key)!, v);
    } catch {
      return JSON.stringify(v);
    }
  };

  /**
   * Config as code (gap batch 9): every setting in effect as one JSON file, to keep in the
   * repository next to the migrations. Secret values never leave the server: the file lists which
   * secrets are set, and applying it leaves them as they are.
   */
  app.get('/admin/v1/settings/export', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const q = req.query as { defaults?: string };
    const values: Record<string, unknown> = {};
    const secrets: string[] = [];
    for (const d of SETTINGS) {
      const st = store.state(d.key);
      if (d.type === 'secret') {
        if (st.override?.value || envValue(d.key)) secrets.push(d.key);
        continue;
      }
      if (q.defaults !== 'true' && !st.override && !st.fromEnv) continue;
      const v = current(d.key);
      if (v !== null) values[d.key] = v;
    }
    await audit(ctx, req, claims, 'settings.export', null, { keys: Object.keys(values).length });
    reply.header('content-disposition', 'attachment; filename="bauta-settings.json"');
    return {
      format: 'bauta-settings',
      version: 1,
      exported_at: new Date().toISOString(),
      values,
      secrets_set: secrets,
    };
  });

  /**
   * Compare a settings file (or {values}) with the settings in effect: what applying it would
   * change, what needs a restart, and which keys it can't use. Changes nothing.
   */
  app.post('/admin/v1/settings/diff', async (req) => {
    await requireService(ctx, req);
    const body = (req.body ?? {}) as { values?: unknown; format?: unknown };
    if (body.format !== undefined && body.format !== 'bauta-settings')
      throw new ApiError(
        400,
        'This is not a BautaBase settings file (format must be "bauta-settings")',
        'invalid_file',
      );
    if (!body.values || typeof body.values !== 'object' || Array.isArray(body.values))
      throw new ApiError(400, 'Send a settings file: {"values": {"SETTING": value}}');
    const changes: {
      key: string;
      label: string;
      section: string;
      current: unknown;
      proposed: unknown;
      restart: boolean;
    }[] = [];
    const problems: { key: string; message: string }[] = [];
    let unchanged = 0;
    for (const [key, proposed] of Object.entries(body.values as Record<string, unknown>)) {
      const def = SETTING_BY_KEY.get(key);
      if (!def) {
        problems.push({ key, message: 'Unknown setting' });
        continue;
      }
      if (proposed !== null) {
        try {
          encodeSetting(def, proposed);
        } catch (e) {
          problems.push({ key, message: (e as Error).message });
          continue;
        }
      }
      const secret = def.type === 'secret';
      // A secret in a file is always a change: its stored value can't be compared.
      if (!secret && canonical(key, current(key)) === canonical(key, proposed)) {
        unchanged++;
        continue;
      }
      changes.push({
        key,
        label: def.label,
        section: def.section,
        current: secret ? '(secret)' : current(key),
        proposed: secret ? (proposed === null ? null : '(secret)') : proposed,
        restart: Boolean(def.restart),
      });
    }
    const proposedValues = body.values as Record<string, unknown>;
    const combined = Object.fromEntries(
      changes.map((c) => {
        const v = proposedValues[c.key];
        return [c.key, v === null ? null : encodeSetting(SETTING_BY_KEY.get(c.key)!, v)];
      }),
    );
    const conflicts = problems.length ? [] : store.check(combined);
    return { changes, unchanged, problems, conflicts, editable: store.editable };
  });

  /** Send a test email with the email settings in effect: checks the SMTP server and credentials. */
  app.post('/admin/v1/settings/test-email', async (req) => {
    const claims = await requireService(ctx, req);
    const to = String(((req.body ?? {}) as { to?: unknown }).to ?? '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new ApiError(400, 'A valid email address is required');
    const mailer = ctx.auth.mailer;
    try {
      await mailer.verify();
      await mailer.send({
        to,
        subject: 'BautaBase test email',
        text: 'This is a test email from your BautaBase project. Your email settings work.',
        html: '<p>This is a test email from your BautaBase project. Your email settings work.</p>',
      });
    } catch (e) {
      throw new ApiError(502, `The email server refused: ${(e as Error).message}`, 'smtp_error');
    }
    await audit(ctx, req, claims, 'settings.test_email', to);
    return { sent: true, mode: mailer.mode };
  });
}
