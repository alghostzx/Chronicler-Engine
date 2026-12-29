import type { FastifyInstance } from 'fastify';
import {
  buildCompactionRefineRequest,
  buildCompactionRequest,
  splitAtPage,
  splitForCompaction,
} from '../ai/compaction.js';
import { COMPACTION_IDLE_TIMEOUT_MS } from '../ai/gateway.js';
import { HttpError, type AppContext } from '../context.js';
import type { Session } from '../db/types.js';
import { assertNoActiveDialogue, idParams, requireSession } from './common.js';
import { friendlyError } from './turnRunner.js';

export function registerCompactionRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { repos, turns } = ctx;

  const requireCompactable = (id: string): Session => {
    const session = requireSession(repos, id);
    assertNoActiveDialogue(repos, id, 'Há um diálogo ativo nesta sessão. Encerre-o antes de compactar.');
    return session;
  };

  // --- Minuta da sinopse (persiste em session_pending_work para sobreviver a F5/restart) -------
  app.post<{
    Params: { id: string };
    Body?: { covered_page_end_index?: number; expected_last_page_id?: string | null } | null;
  }>(
    '/api/sessions/:id/compact/preview',
    {
      schema: {
        params: idParams,
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            covered_page_end_index: { type: 'integer', minimum: 1 },
            expected_last_page_id: { type: ['string', 'null'] },
          },
        },
      },
    },
    async (req) => {
      const session = requireCompactable(req.params.id);
      const active = repos.pages.listActive(session.id);
      if (req.body?.expected_last_page_id !== undefined) {
        const actual = active.at(-1)?.id ?? null;
        if (actual !== req.body.expected_last_page_id) {
          throw new HttpError(
            409,
            'A crônica foi atualizada em outra aba ou dispositivo. Sincronizando o estado atual…',
            'stale_state',
          );
        }
      }
      if (active.length < 2) {
        throw new HttpError(409, 'É preciso ao menos 2 páginas ativas para compactar a crônica.');
      }
      const requestedEnd = req.body?.covered_page_end_index;
      const split =
        requestedEnd !== undefined
          ? splitAtPage(active, requestedEnd)
          : splitForCompaction(active);
      if (!split) {
        throw new HttpError(
          409,
          'A página limite escolhida é inválida. Escolha uma página ativa que preserve ao menos a última página no Tome.',
        );
      }

      const gateway = ctx.gatewayProvider();
      const model = await ctx.models.resolve(session);
      const archives = repos.archives.list(session.id);
      const { systemInstruction, userText } = buildCompactionRequest({ session, archives, past: split.past });

      const job = turns.jobs.start(session.id, 'compaction_preview', {
        retainOnComplete: true,
        meta: { covered_page_end_index: split.past.at(-1)!.order_index },
        formatError: (err) => {
          req.log.error({ err }, 'Falha ao gerar a sinopse');
          return friendlyError(err).replace('narrativa', 'sinopse');
        },
        run: async (handle) => {
          handle.emit('start', { model, job_id: handle.id, kind: handle.kind });
          let summary = '';
          for await (const fragment of gateway.streamGenerate({
            model,
            systemInstruction,
            userText,
            signal: handle.signal,
            idleTimeoutMs: COMPACTION_IDLE_TIMEOUT_MS,
            thinkingLevel: 'minimal',
          })) {
            summary += fragment;
          }
          summary = summary.trim();
          if (summary.length === 0) throw new HttpError(502, 'O modelo não devolveu nenhuma sinopse.');

          const result = {
            summary_text: summary,
            covered_page_start_index: split.past[0]!.order_index,
            covered_page_end_index: split.past.at(-1)!.order_index,
            pages_to_archive: split.past.length,
            pages_to_keep: split.keep.length,
            next_volume_number: repos.archives.list(session.id).length + 1,
            model,
          };
          repos.pendingWork.upsert(session.id, 'compaction', result);
          return { result };
        },
      });

      return turns.jobs.waitForResult(job);
    },
  );

  // --- Refinamento da sinopse (assíncrono + persistido em session_pending_work) ----------------
  app.post<{
    Params: { id: string };
    Body: { current_summary: string; covered_page_end_index: number };
  }>(
    '/api/sessions/:id/compact/refine',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['current_summary', 'covered_page_end_index'],
          additionalProperties: false,
          properties: {
            current_summary: { type: 'string', minLength: 1, maxLength: 200_000 },
            covered_page_end_index: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (req) => {
      const session = requireCompactable(req.params.id);
      const active = repos.pages.listActive(session.id);
      if (active.length < 2) {
        throw new HttpError(409, 'É preciso ao menos 2 páginas ativas para compactar a crônica.');
      }
      const currentSummary = req.body.current_summary.trim();
      if (currentSummary.length === 0) {
        throw new HttpError(400, 'A sinopse atual não pode ser vazia para refinamento.');
      }
      const split = splitAtPage(active, req.body.covered_page_end_index);
      if (!split) {
        throw new HttpError(
          409,
          'A página limite escolhida é inválida. Escolha uma página ativa que preserve ao menos a última página no Tome.',
        );
      }

      const gateway = ctx.gatewayProvider();
      const model = await ctx.models.resolve(session);
      const archives = repos.archives.list(session.id);
      const { systemInstruction, userText } = buildCompactionRefineRequest({
        session,
        archives,
        past: split.past,
        currentSummary,
      });
      const existingTitle = repos.pendingWork.get(session.id, 'compaction')?.payload.title;

      const job = turns.jobs.start(session.id, 'compaction_refine', {
        retainOnComplete: true,
        meta: { covered_page_end_index: split.past.at(-1)!.order_index },
        formatError: (err) => {
          req.log.error({ err }, 'Falha ao refinar a sinopse');
          return friendlyError(err).replace('narrativa', 'sinopse');
        },
        run: async (handle) => {
          handle.emit('start', { model, job_id: handle.id, kind: handle.kind });
          let summary = '';
          for await (const fragment of gateway.streamGenerate({
            model,
            systemInstruction,
            userText,
            signal: handle.signal,
            idleTimeoutMs: COMPACTION_IDLE_TIMEOUT_MS,
            thinkingLevel: 'minimal',
          })) {
            summary += fragment;
          }
          summary = summary.trim();
          if (summary.length === 0) throw new HttpError(502, 'O modelo não devolveu nenhuma sinopse.');

          const result = {
            ...(existingTitle ? { title: existingTitle } : {}),
            summary_text: summary,
            covered_page_start_index: split.past[0]!.order_index,
            covered_page_end_index: split.past.at(-1)!.order_index,
            pages_to_archive: split.past.length,
            pages_to_keep: split.keep.length,
            next_volume_number: repos.archives.list(session.id).length + 1,
            model,
          };
          repos.pendingWork.upsert(session.id, 'compaction', result);
          return { result };
        },
      });

      return turns.jobs.waitForResult(job);
    },
  );

  // --- Consolidação (revisão humana já feita) ---------------------------------------------------
  app.post<{
    Params: { id: string };
    Body: { title?: string; summary_text: string; covered_page_start_index: number; covered_page_end_index: number };
  }>(
    '/api/sessions/:id/compact/commit',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['summary_text', 'covered_page_start_index', 'covered_page_end_index'],
          additionalProperties: false,
          properties: {
            title: { type: 'string', maxLength: 160 },
            summary_text: { type: 'string', minLength: 1, maxLength: 200_000 },
            covered_page_start_index: { type: 'integer', minimum: 1 },
            covered_page_end_index: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (req) => {
      const session = requireCompactable(req.params.id);
      const { covered_page_start_index: start, covered_page_end_index: end } = req.body;
      const summary = req.body.summary_text.trim();
      const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
      if (summary.length === 0) throw new HttpError(400, 'A sinopse não pode ser vazia.');

      return turns.withClaim(session.id, async () => {
        const active = repos.pages.listActive(session.id);
        // A faixa precisa ser exatamente um prefixo das páginas ativas, preservando ao menos o último.
        const valid =
          active.length >= 2 &&
          active[0]!.order_index === start &&
          end >= start &&
          end < active.at(-1)!.order_index &&
          active.some((b) => b.order_index === end);
        if (!valid) {
          throw new HttpError(409, 'A faixa de páginas mudou desde a minuta. Gere uma nova minuta da sinopse.');
        }

        const archivedIds = active
          .filter((b) => b.order_index >= start && b.order_index <= end)
          .map((b) => b.id);

        const result = repos.transaction(() => {
          const archive = repos.archives.create(session.id, {
            title,
            summary_text: summary,
            covered_page_start_index: start,
            covered_page_end_index: end,
          });
          const archived = repos.pages.archiveRange(session.id, start, end);
          // Sinopses dos volumes são injetadas dinamicamente no contexto do Narrador, sem poluir world_context.
          repos.pendingWork.delete(session.id, 'compaction');
          repos.sessions.touch(session.id);
          const updated = repos.sessions.get(session.id)!;
          return { archive, session: updated, archived_pages: archived };
        });

        // Libera os trechos WAV em cache das páginas arquivadas (preserva o MP3 consolidado)
        repos.audio.deleteChunksForPages(archivedIds);
        turns.jobs.dismiss(session.id);
        ctx.events.publish(session.id, 'archive_updated');

        return result;
      });
    },
  );
}
