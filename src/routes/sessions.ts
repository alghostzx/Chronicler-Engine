import type { FastifyInstance } from 'fastify';
import { HttpError, type AppContext } from '../context.js';
import { buildStoryMarkdown, contentDisposition, type ExportScope } from '../export.js';
import { DEFAULT_SYSTEM_RULES } from '../prompts/narrator.js';
import { computeChronicleStats } from '../stats.js';
import { idParams, requireSession as getSession } from './common.js';
import { publicDialogue } from './dialogue.js';
import { getHpAlertPercent } from './settings.js';

export const THEMES = ['medieval', 'cyberpunk', 'pos-apocaliptico', 'contemporaneo', 'aventura'] as const;

const sessionFields = {
  title: { type: 'string', minLength: 1, maxLength: 200 },
  system_rules: { type: 'string', minLength: 1 },
  world_context: { type: 'string' },
  active_theme: { type: 'string', enum: THEMES },
  token_limit: { type: 'integer', minimum: 1000, maximum: 10_000_000 },
  model: { type: ['string', 'null'], maxLength: 200 },
  tts_auto: { type: ['boolean', 'null'] },
};

export function registerSessionRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { repos } = ctx;

  const requireSession = (id: string) => getSession(repos, id);

  app.get('/api/sessions', async () => ({ sessions: repos.sessions.list() }));

  app.post<{
    Body: {
      title: string;
      system_rules?: string;
      world_context?: string;
      active_theme?: string;
      token_limit?: number;
      model?: string | null;
      tts_auto?: boolean | null;
    };
  }>(
    '/api/sessions',
    {
      schema: {
        body: { type: 'object', required: ['title'], additionalProperties: false, properties: sessionFields },
      },
    },
    async (req, reply) => {
      const b = req.body;
      const session = repos.sessions.create({
        title: b.title.trim(),
        system_rules: b.system_rules ?? DEFAULT_SYSTEM_RULES,
        world_context: b.world_context ?? '',
        active_theme: b.active_theme,
        token_limit: b.token_limit,
        model: b.model,
        tts_auto: b.tts_auto,
      });
      return reply.code(201).send({ session });
    },
  );

  app.get<{ Params: { id: string } }>('/api/sessions/:id', { schema: { params: idParams } }, async (req) => {
    const session = requireSession(req.params.id);
    const active = repos.dialogues.getActive(session.id);
    const archivedWithAudio = ctx.audio.decorate(repos.pages.listAll(session.id).filter((p) => p.is_archived));
    const archivedPages = archivedWithAudio.map((p) => {
      const trimmed = p.generated_text.trim();
      return {
        id: p.id,
        order_index: p.order_index,
        kind: p.kind,
        npc_name: p.npc_name,
        word_count: trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length,
        char_count: p.generated_text.length,
        audio: p.audio,
      };
    });
    return {
      session,
      pages: ctx.audio.decorate(repos.pages.listActive(session.id)),
      archives: repos.archives.list(session.id),
      archived_pages: archivedPages,
      active_dialogue: active ? publicDialogue(active, repos.dialogues.listParticipants(active.id)) : null,
      known_npcs: repos.dialogues.listKnownNpcNames(session.id),
      active_job: ctx.turns.jobs.getSnapshot(session.id),
      pending_work: repos.pendingWork.listMap(session.id),
      state_rev: ctx.events.currentRev(session.id),
      tts_enabled: ctx.audio.getSettings().enabled,
      hp_alert_percent: getHpAlertPercent((k) => repos.settings.get(k)),
    };
  });

  // Stream SSE de eventos de estado da sessão (servidor como máquina de estados -> clientes espelham).
  app.get<{ Params: { id: string }; Querystring: { since?: number } }>(
    '/api/sessions/:id/events',
    {
      schema: {
        params: idParams,
        querystring: {
          type: 'object',
          properties: { since: { type: 'integer', minimum: 0 } },
        },
      },
    },
    async (req, reply) => {
      const session = requireSession(req.params.id);
      await ctx.events.attachSse(session.id, req, reply, req.query.since);
    },
  );

  // Reconecta ao stream SSE do job em andamento na sessão (sobrevive a F5 / troca de aba / outro dispositivo).
  app.get<{ Params: { id: string } }>(
    '/api/sessions/:id/active-job/stream',
    { schema: { params: idParams } },
    async (req, reply) => {
      const session = requireSession(req.params.id);
      const attached = await ctx.turns.jobs.attachSse(session.id, req, reply, { replay: true });
      if (!attached) {
        throw new HttpError(404, 'Nenhuma geração em andamento nesta sessão.');
      }
    },
  );

  // Cancela explicitamente o job em andamento nesta sessão (1 clique, atômico).
  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/active-job/cancel',
    { schema: { params: idParams } },
    async (req) => {
      const session = requireSession(req.params.id);
      return { cancelled: ctx.turns.jobs.cancel(session.id) };
    },
  );

  // Dispensa um resultado pronto de modal (decomposição / compactação) ou erro retido em memória.
  app.delete<{ Params: { id: string } }>(
    '/api/sessions/:id/active-job',
    { schema: { params: idParams } },
    async (req) => {
      const session = requireSession(req.params.id);
      return { dismissed: ctx.turns.jobs.dismiss(session.id) };
    },
  );

  // Painel de estatísticas da crônica (palavras, volumes, evolução por página, ritmo, NPCs e modelos).
  app.get<{ Params: { id: string } }>(
    '/api/sessions/:id/stats',
    { schema: { params: idParams } },
    async (req) => {
      const session = requireSession(req.params.id);
      const pages = repos.pages.listAll(session.id);
      const archives = repos.archives.list(session.id);
      const participantsByPage = repos.dialogues.listParticipantsBySessionPages(session.id);
      return computeChronicleStats({ pages, archives, participantsByPage });
    },
  );

  // Exporta a história como arquivo Markdown (download). Por padrão (`scope=all`) inclui também as
  // páginas já consumidas por volumes; `active` = só o que está no Tome; `archived` = só as dos volumes.
  const SCOPE_SUFFIX: Record<ExportScope, string> = { all: '', active: ' — no Tome', archived: ' — volumes' };
  app.get<{ Params: { id: string }; Querystring: { include_context?: boolean; scope?: ExportScope } }>(
    '/api/sessions/:id/export',
    {
      schema: {
        params: idParams,
        querystring: {
          type: 'object',
          properties: {
            include_context: { type: 'boolean' },
            scope: { type: 'string', enum: ['all', 'active', 'archived'] },
          },
        },
      },
    },
    async (req, reply) => {
      const session = requireSession(req.params.id);
      const scope = req.query.scope ?? 'all';
      const all = repos.pages.listAll(session.id);
      const pages = scope === 'all' ? all : all.filter((p) => p.is_archived === (scope === 'archived'));
      if (scope === 'archived' && pages.length === 0) {
        throw new HttpError(409, 'Nenhuma página foi consumida por um volume ainda.');
      }
      const markdown = buildStoryMarkdown({
        session,
        pages,
        archives: repos.archives.list(session.id),
        exportedAt: new Date(),
        includeContext: req.query.include_context === true,
      });
      return reply
        .header('Content-Type', 'text/markdown; charset=utf-8')
        .header('Content-Disposition', contentDisposition(session.title + SCOPE_SUFFIX[scope]))
        .header('Cache-Control', 'no-store')
        .send(markdown);
    },
  );

  app.put<{ Params: { id: string }; Body: Record<string, unknown> }>(
    '/api/sessions/:id/context',
    {
      schema: {
        params: idParams,
        body: { type: 'object', additionalProperties: false, minProperties: 1, properties: sessionFields },
      },
    },
    async (req) => {
      requireSession(req.params.id);
      const session = repos.sessions.update(req.params.id, req.body);
      ctx.events.publish(req.params.id, 'context_updated');
      return { session };
    },
  );

  // Ativa o compartilhamento por permalink de forma irreversível (nunca desliga para não quebrar links).
  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/share/enable',
    { schema: { params: idParams } },
    async (req) => {
      requireSession(req.params.id);
      const session = repos.sessions.enableShare(req.params.id)!;
      ctx.events.publish(req.params.id, 'context_updated');
      return { session };
    },
  );

  // Salva (ou limpa) o rascunho de prompt de uma página nova na Doca.
  app.put<{ Params: { id: string }; Body: { draft_prompt: string; updated_at?: number } }>(
    '/api/sessions/:id/draft',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['draft_prompt'],
          additionalProperties: false,
          properties: {
            draft_prompt: { type: 'string', minLength: 0, maxLength: 20000 },
            updated_at: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (req) => {
      requireSession(req.params.id);
      const ts = req.body.updated_at && req.body.updated_at > 0 ? req.body.updated_at : Date.now();
      const session = repos.sessions.setDraftPrompt(req.params.id, req.body.draft_prompt, ts)!;
      ctx.events.publish(req.params.id, 'draft_updated');
      return { draft_prompt: session.draft_prompt, draft_updated_at: session.draft_updated_at };
    },
  );

  // Persiste (autosave) um trabalho pendente editado em modal (decomposição, compactação ou cérebro de NPC).
  app.put<{
    Params: { id: string; kind: 'decompose' | 'compaction' | 'npc_brain' };
    Body: { payload: Record<string, unknown> };
  }>(
    '/api/sessions/:id/pending-work/:kind',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id', 'kind'],
          properties: {
            id: { type: 'string', minLength: 1 },
            kind: { type: 'string', enum: ['decompose', 'compaction', 'npc_brain'] },
          },
        },
        body: {
          type: 'object',
          required: ['payload'],
          additionalProperties: false,
          properties: {
            payload: { type: 'object' },
          },
        },
      },
    },
    async (req) => {
      const session = requireSession(req.params.id);
      const entry = repos.pendingWork.upsert(
        session.id,
        req.params.kind,
        req.body.payload as never,
      );
      ctx.events.publish(session.id, 'pending_work_updated');
      return { entry };
    },
  );

  // Descarta explicitamente um trabalho pendente persistido em SQLite (e limpa job retido correspondente).
  app.delete<{ Params: { id: string; kind: 'composed' | 'decompose' | 'compaction' | 'npc_brain' } }>(
    '/api/sessions/:id/pending-work/:kind',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id', 'kind'],
          properties: {
            id: { type: 'string', minLength: 1 },
            kind: { type: 'string', enum: ['composed', 'decompose', 'compaction', 'npc_brain'] },
          },
        },
      },
    },
    async (req) => {
      const session = requireSession(req.params.id);
      if (req.params.kind === 'composed' && ctx.turns.jobs.isRunning(session.id)) {
        throw new HttpError(409, 'Aguarde ou cancele a geração em andamento antes de descartar.');
      }
      const deleted = repos.pendingWork.delete(session.id, req.params.kind);
      ctx.turns.jobs.dismiss(session.id);
      if (deleted) ctx.events.publish(session.id, 'pending_work_updated');
      return { deleted };
    },
  );

  app.delete<{ Params: { id: string } }>('/api/sessions/:id', { schema: { params: idParams } }, async (req, reply) => {
    requireSession(req.params.id);
    ctx.audio.cancelMany(repos.pages.listAll(req.params.id).map((p) => p.id));
    repos.sessions.delete(req.params.id);
    repos.audio.reclaim();
    return reply.code(204).send();
  });
}
