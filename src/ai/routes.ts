import type { FastifyInstance, FastifyRequest } from 'fastify';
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
        // The policies mode needs sql:owner (checked by the access policy for this route); it may
        // run setup SQL in a transaction that is always rolled back.
        {
          canTestPolicies: mode === 'policies',
          // Explain Analyze really runs the query as the owner: it needs sql:owner, as on /admin/v1/database/explain.
          canAnalyze: (req.adminActor?.permissions ?? SERVICE_KEY_ACTOR.permissions).has('sql:owner'),
          // Operations data (M3.6), read-only, for those who may read it in Studio.
          canReadLogs: (req.adminActor?.permissions ?? SERVICE_KEY_ACTOR.permissions).has('logs:read'),
          canReadIncidents: (req.adminActor?.permissions ?? SERVICE_KEY_ACTOR.permissions).has('metrics:read'),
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
      // Every statement the model ran, so the record shows what it did, not only which tools.
      sql: r.tools.filter((t) => t.sql).map((t) => ({ tool: t.name, sql: t.sql })),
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

  // ------------------------------------------------------------------ saved conversations (batch 9 theme 6)

  /** Conversations belong to whoever had them: a member, a token, or the service key. */
  const ownerOf = async (req: FastifyRequest) => {
    const admin = await requireService(ctx, req);
    return String(req.adminActor?.label ?? admin.actor ?? admin.role);
  };
  const chatId = (raw: unknown) => {
    const id = String(raw ?? '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      throw new ApiError(404, 'Conversation not found', 'not_found');
    return id.toLowerCase();
  };
  const MAX_CHATS = 200;
  const MAX_BYTES = 2_000_000;

  app.get('/admin/v1/ai/chats', async (req) => {
    const owner = await ownerOf(req);
    const r = await ctx.db.query(
      `SELECT id, mode, title, jsonb_array_length(messages) AS messages, created_at, updated_at
         FROM bauta.assistant_chats WHERE owner = $1 ORDER BY updated_at DESC LIMIT 100`,
      [owner],
    );
    return { items: r.rows };
  });

  app.get('/admin/v1/ai/chats/:id', async (req) => {
    const owner = await ownerOf(req);
    const r = await ctx.db.query(
      `SELECT id, mode, title, messages, created_at, updated_at FROM bauta.assistant_chats WHERE id = $1 AND owner = $2`,
      [chatId((req.params as { id: string }).id), owner],
    );
    if (!r.rowCount) throw new ApiError(404, 'Conversation not found', 'not_found');
    return r.rows[0];
  });

  /** Save a conversation (created on first save). Only its owner can read or change it. */
  app.put('/admin/v1/ai/chats/:id', async (req) => {
    const owner = await ownerOf(req);
    const id = chatId((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { mode?: unknown; title?: unknown; messages?: unknown };
    const mode = String(b.mode ?? 'assistant') as Mode;
    if (!MODES.includes(mode)) throw new ApiError(400, `mode must be one of ${MODES.join(', ')}`);
    if (!Array.isArray(b.messages) || b.messages.length > 200)
      throw new ApiError(400, 'messages: a list of at most 200 turns');
    const messages = b.messages.map((m: Record<string, unknown>) => {
      if ((m?.role !== 'user' && m?.role !== 'assistant') || typeof m.content !== 'string')
        throw new ApiError(400, 'Each message needs role user|assistant and text content');
      return {
        role: m.role,
        content: m.content,
        ...(Array.isArray(m.proposals) && { proposals: m.proposals.slice(0, 20) }),
        ...(Array.isArray(m.tools) && { tools: m.tools.slice(0, 50) }),
      };
    });
    const json = JSON.stringify(messages);
    if (json.length > MAX_BYTES) throw new ApiError(413, 'This conversation is too long to save: start a new one');
    const first = messages.find((m) => m.role === 'user')?.content ?? 'New conversation';
    const title = (typeof b.title === 'string' && b.title.trim() ? b.title : first)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    const r = await ctx.db.query(
      `INSERT INTO bauta.assistant_chats (id, owner, mode, title, messages) VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (id) DO UPDATE SET mode = EXCLUDED.mode, title = EXCLUDED.title, messages = EXCLUDED.messages,
              updated_at = now()
        WHERE bauta.assistant_chats.owner = EXCLUDED.owner
       RETURNING id, mode, title, created_at, updated_at`,
      [id, owner, mode, title, json],
    );
    if (!r.rowCount) throw new ApiError(404, 'Conversation not found', 'not_found');
    // Keep the newest conversations per person.
    await ctx.db.query(
      `DELETE FROM bauta.assistant_chats WHERE owner = $1 AND id NOT IN
         (SELECT id FROM bauta.assistant_chats WHERE owner = $1 ORDER BY updated_at DESC LIMIT ${MAX_CHATS})`,
      [owner],
    );
    return r.rows[0];
  });

  app.delete('/admin/v1/ai/chats/:id', async (req, reply) => {
    const owner = await ownerOf(req);
    const r = await ctx.db.query(`DELETE FROM bauta.assistant_chats WHERE id = $1 AND owner = $2`, [
      chatId((req.params as { id: string }).id),
      owner,
    ]);
    if (!r.rowCount) throw new ApiError(404, 'Conversation not found', 'not_found');
    return reply.code(204).send();
  });
}
