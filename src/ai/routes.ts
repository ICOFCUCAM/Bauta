import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { SERVICE_KEY_ACTOR } from '../admin/access.js';
import { ApiError } from '../rest/query.js';
import { MODES, type Assistant, type ChatTurn, type Mode } from './assistant.js';
import { testPolicies } from './policies.js';

/** AI assistants and the policy tester (design 10). */
export function aiRoutes(app: FastifyInstance, ctx: Ctx, assistant: Assistant) {
  // Each request can run many model calls: a per-person hourly budget keeps costs bounded.
  const used = new Map<string, { hour: number; n: number }>();
  const PER_HOUR = 60;

  app.get('/admin/v1/ai', async (req) => {
    await requireService(ctx, req);
    return assistant.info();
  });

  app.post('/admin/v1/ai/chat', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { messages?: unknown; mode?: unknown; context?: unknown };
    const mode = (b.mode ?? 'assistant') as Mode;
    if (!MODES.includes(mode)) throw new ApiError(400, `mode must be one of ${MODES.join(', ')}`);
    if (!Array.isArray(b.messages) || !b.messages.length || b.messages.length > 50)
      throw new ApiError(400, 'messages: 1 to 50 {role, content} turns');
    const turns: ChatTurn[] = b.messages.map((m: { role?: unknown; content?: unknown }) => {
      if ((m?.role !== 'user' && m?.role !== 'assistant') || typeof m.content !== 'string' || !m.content.trim())
        throw new ApiError(400, 'Each message needs role user|assistant and text content');
      if (m.content.length > 100_000) throw new ApiError(413, 'A message is too long');
      return { role: m.role, content: m.content };
    });
    const c = (b.context ?? {}) as { sql?: unknown; table?: unknown };
    const who = String(admin.actor ?? admin.sub ?? admin.role);
    const hour = Math.floor(Date.now() / 3_600_000);
    const u = used.get(who);
    if (u && u.hour === hour && u.n >= PER_HOUR)
      throw new ApiError(429, `At most ${PER_HOUR} assistant requests per hour per person`, 'ai_rate_limited');
    used.set(who, { hour, n: u && u.hour === hour ? u.n + 1 : 1 });

    let r;
    try {
      r = await assistant.chat(
        turns,
        mode,
        {
          sql: typeof c.sql === 'string' ? c.sql : undefined,
          table: typeof c.table === 'string' ? c.table : undefined,
        },
        // The policies mode needs sql:write (checked by the access policy for this route); it may
        // run setup SQL in a transaction that is always rolled back.
        {
          canTestPolicies: mode === 'policies',
          // Explain Analyze really runs the query: it needs sql:write, as on /admin/v1/database/explain.
          canAnalyze: (req.adminActor?.permissions ?? SERVICE_KEY_ACTOR.permissions).has('sql:write'),
        },
      );
    } catch (e) {
      const err = e as { status?: number; message: string };
      if (err instanceof ApiError) throw e;
      // Errors from the model provider: a bad key, rate limits, overload.
      if (err.status === 401 || err.status === 403)
        throw new ApiError(502, 'The AI provider rejected the API key (AI_API_KEY)', 'ai_auth');
      if (err.status === 429)
        throw new ApiError(429, 'The AI provider is rate limiting; try again shortly', 'ai_rate_limited');
      throw new ApiError(502, `The AI provider failed: ${err.message}`, 'ai_failed');
    }
    // What was asked and done is audited; the conversation itself is not stored.
    await audit(ctx, req, admin, 'ai.chat', mode, {
      tools: r.tools.map((t) => t.name),
      proposals: r.proposals.map((p) => p.title),
      model: r.model,
      tokens: r.usage.input_tokens + r.usage.output_tokens,
    });
    return r;
  });

  app.post('/admin/v1/database/policies/test', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { setup?: unknown; cases?: unknown };
    const r = await testPolicies(ctx.db, typeof b.setup === 'string' ? b.setup : '', b.cases as never);
    await audit(ctx, req, admin, 'database.policies.test', null, {
      cases: Array.isArray(b.cases) ? b.cases.length : 0,
    });
    return r;
  });
}
