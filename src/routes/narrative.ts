import type { FastifyInstance } from 'fastify';
import { buildNarratorRequest } from '../ai/contextBuilder.js';
import { parseDialoguePage } from '../ai/dialogueProse.js';
import { buildDecomposeRequest, parseDecomposeResponse } from '../ai/promptDecomposer.js';
import { HttpError, type AppContext } from '../context.js';
import type { Session } from '../db/types.js';
import { assertNoActiveDialogue, assertNotArchived, assertNotBusy, idParams, requirePage, requireSession } from './common.js';
import { publicDialogue } from './dialogue.js';
import { friendlyError } from './turnRunner.js';

const composedPartsSchema = {
  type: 'array',
  minItems: 2,
  maxItems: 12,
  items: { type: 'string', minLength: 1, maxLength: 20000 },
};

const composedPartTitlesSchema = {
  type: 'array',
  maxItems: 12,
  items: { type: 'string', maxLength: 300 },
};

const instructionBody = {
  type: 'object',
  required: ['player_instruction'],
  additionalProperties: false,
  properties: {
    player_instruction: { type: 'string', minLength: 1, maxLength: 20000 },
    composed_parts: composedPartsSchema,
    composed_part_titles: composedPartTitlesSchema,
    composed_shared_context: { type: 'string', maxLength: 20000 },
    expected_last_page_id: { type: ['string', 'null'] },
  },
};

function assertExpectedLastPage(
  expected: string | null | undefined,
  activePages: { id: string }[],
): void {
  if (expected === undefined) return;
  const actual = activePages.at(-1)?.id ?? null;
  if (actual !== expected) {
    throw new HttpError(
      409,
      'A crônica foi atualizada em outra aba ou dispositivo. Sincronizando o estado atual…',
      'stale_state',
    );
  }
}

export function registerNarrativeRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { repos, turns, audio } = ctx;

  const getSession = (id: string): Session => requireSession(repos, id);
  const getPage = (id: string) => requirePage(repos, id);
  const checkNoActiveDialogue = (sessionId: string) => assertNoActiveDialogue(repos, sessionId);

  // --- Decomposição de prompt longo em sub-prompts (Planejador) --------------------------------
  app.post<{
    Params: { id: string };
    Body: {
      player_instruction: string;
      guidance?: string;
      before_page_id?: string;
      target_parts?: number;
      include_recent_context?: boolean;
      expected_last_page_id?: string | null;
    };
  }>(
    '/api/sessions/:id/narrative/decompose',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['player_instruction'],
          additionalProperties: false,
          properties: {
            player_instruction: { type: 'string', minLength: 1, maxLength: 20000 },
            guidance: { type: 'string', maxLength: 4000 },
            before_page_id: { type: 'string', minLength: 1 },
            target_parts: { type: 'integer', minimum: 2, maximum: 10 },
            include_recent_context: { type: 'boolean' },
            expected_last_page_id: { type: ['string', 'null'] },
          },
        },
      },
    },
    async (req) => {
      const session = getSession(req.params.id);
      const instruction = req.body.player_instruction.trim();
      if (instruction.length === 0) {
        throw new HttpError(400, 'Informe o esboço do jogador para decompor.');
      }
      const includeRecentContext = req.body.include_recent_context !== false;
      const allActive = repos.pages.listActive(session.id);
      if (!req.body.before_page_id) {
        assertExpectedLastPage(req.body.expected_last_page_id, allActive);
      }
      let recentPages = includeRecentContext ? allActive : [];
      let laterCount = 0;
      if (req.body.before_page_id) {
        const target = requirePage(repos, req.body.before_page_id);
        if (target.session_id !== session.id) {
          throw new HttpError(404, 'Página não encontrada nesta sessão.');
        }
        laterCount = allActive.filter((p) => p.order_index > target.order_index).length;
        if (includeRecentContext) {
          recentPages = recentPages.filter((p) => p.order_index < target.order_index);
        }
      }

      const gateway = ctx.gatewayProvider();
      const model = await ctx.models.resolve(session);
      const generateReq = buildDecomposeRequest({
        model,
        recentPages,
        playerInstruction: instruction,
        guidance: req.body.guidance,
        targetParts: req.body.target_parts,
      });

      const job = turns.jobs.start(session.id, 'decompose', {
        retainOnComplete: true,
        meta: {
          player_instruction: instruction,
          ...(req.body.before_page_id ? { before_page_id: req.body.before_page_id } : {}),
          ...(laterCount > 0 ? { later_count: laterCount } : {}),
          ...(req.body.target_parts !== undefined ? { target_parts: req.body.target_parts } : {}),
          ...(req.body.guidance?.trim() ? { guidance: req.body.guidance.trim() } : {}),
        },
        formatError: (err) => {
          req.log.error({ err }, 'Falha ao decompor prompt longo');
          return friendlyError(err).replace('narrativa', 'decomposição do prompt');
        },
        run: async (handle) => {
          handle.emit('start', { model, job_id: handle.id, kind: handle.kind });
          let raw = '';
          for await (const fragment of gateway.streamGenerate({ ...generateReq, signal: handle.signal })) {
            raw += fragment;
          }
          const result = parseDecomposeResponse(raw);
          repos.pendingWork.upsert(session.id, 'decompose', {
            player_instruction: instruction,
            ...(req.body.before_page_id ? { before_page_id: req.body.before_page_id } : {}),
            ...(laterCount > 0 ? { later_count: laterCount } : {}),
            ...(req.body.target_parts !== undefined ? { target_parts: req.body.target_parts } : {}),
            ...(req.body.guidance?.trim() ? { guidance: req.body.guidance.trim() } : {}),
            shared_context: result.shared_context,
            parts: result.parts,
          });
          return { result };
        },
      });

      return turns.jobs.waitForResult(job);
    },
  );

  // --- Retomada de página composta interrompida (checkpoint incremental) ----------------------
  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/narrative/composed/resume',
    { schema: { params: idParams } },
    async (req, reply) => {
      const session = getSession(req.params.id);
      checkNoActiveDialogue(session.id);
      const pending = repos.pendingWork.get(session.id, 'composed');
      if (!pending) {
        throw new HttpError(404, 'Nenhuma página composta interrompida encontrada para retomar.');
      }
      const p = pending.payload;
      const active = repos.pages.listActive(session.id);
      const archives = repos.archives.list(session.id);
      const composedParts = p.parts.map((part) => part.prompt);
      const partTitles = p.parts.map((part) => part.title);

      if (p.mode === 'regenerate' && p.target_page_id) {
        const page = getPage(p.target_page_id);
        assertNotArchived(page, 'regeneradas');
        const precedingPages = active.filter((b) => b.order_index < page.order_index);
        const following = active.filter((b) => b.order_index > page.order_index);

        await turns.runComposed(req, reply, {
          session,
          archives,
          precedingPages,
          parts: composedParts,
          sharedContext: p.shared_context,
          preservedParts: p.generated_parts,
          checkpoint: {
            mode: 'regenerate',
            targetPageId: page.id,
            playerInstruction: p.player_instruction,
            partTitles,
            laterCount: following.length,
          },
          meta: { replace_id: page.id },
          persist: (result, model, generatedParts) => {
            const outcome = repos.transaction(() => {
              const discarded = repos.pages.deleteAfter(session.id, page.order_index);
              repos.pages.replaceGeneration(page.id, {
                player_instruction: p.player_instruction,
                generated_text: result.narrative_text,
                model_identifier: model,
                shared_context: p.shared_context,
              });
              repos.pages.replaceParts(
                page.id,
                p.shared_context,
                composedParts.map((prompt, idx) => ({
                  title: (partTitles[idx] ?? '').trim() || `Parte ${idx + 1}`,
                  prompt,
                  generated_text: generatedParts[idx] ?? '',
                })),
              );
              const updated = repos.pages.get(page.id)!;
              repos.audio.delete(page.id);
              const dialogue = turns.maybeCreateDialogue(session.id, result);
              repos.pendingWork.delete(session.id, 'composed');
              repos.pendingWork.delete(session.id, 'decompose');
              repos.sessions.touch(session.id);
              return { page: updated, discarded, dialogue };
            });
            audio.cancelMany([page.id, ...following.map((f) => f.id)]);
            repos.audio.reclaim();
            return outcome;
          },
        });
        return;
      }

      await turns.runComposed(req, reply, {
        session,
        archives,
        precedingPages: active,
        parts: composedParts,
        sharedContext: p.shared_context,
        preservedParts: p.generated_parts,
        checkpoint: {
          mode: 'next',
          playerInstruction: p.player_instruction,
          partTitles,
        },
        persist: (result, model, generatedParts) =>
          repos.transaction(() => {
            const inserted = repos.pages.append(session.id, {
              player_instruction: p.player_instruction,
              generated_text: result.narrative_text,
              model_identifier: model,
              shared_context: p.shared_context,
            });
            repos.pages.replaceParts(
              inserted.id,
              p.shared_context,
              composedParts.map((prompt, idx) => ({
                title: (partTitles[idx] ?? '').trim() || `Parte ${idx + 1}`,
                prompt,
                generated_text: generatedParts[idx] ?? '',
              })),
            );
            const page = repos.pages.get(inserted.id)!;
            const dialogue = turns.maybeCreateDialogue(session.id, result);
            repos.pendingWork.delete(session.id, 'composed');
            repos.pendingWork.delete(session.id, 'decompose');
            repos.sessions.setDraftPrompt(session.id, '');
            repos.sessions.touch(session.id);
            return { page, discarded: 0, dialogue };
          }),
      });
    },
  );

  // --- Próxima página -------------------------------------------------------------------
  app.post<{
    Params: { id: string };
    Body: {
      player_instruction: string;
      composed_parts?: string[];
      composed_part_titles?: string[];
      composed_shared_context?: string;
      expected_last_page_id?: string | null;
    };
  }>(
    '/api/sessions/:id/narrative/next',
    { schema: { params: idParams, body: instructionBody } },
    async (req, reply) => {
      const session = getSession(req.params.id);
      checkNoActiveDialogue(session.id);
      const instruction = req.body.player_instruction;
      const composedParts = req.body.composed_parts?.map((p) => p.trim()).filter((p) => p.length > 0);
      if (req.body.composed_parts && (!composedParts || composedParts.length < 2)) {
        throw new HttpError(400, 'Informe ao menos 2 partes não vazias para a página composta.');
      }

      const precedingPages = repos.pages.listActive(session.id);
      assertExpectedLastPage(req.body.expected_last_page_id, precedingPages);
      const archives = repos.archives.list(session.id);
      const sharedContext = (req.body.composed_shared_context ?? '').trim();
      const partTitles = req.body.composed_part_titles ?? [];

      if (composedParts) {
        await turns.runComposed(req, reply, {
          session,
          archives,
          precedingPages,
          parts: composedParts,
          sharedContext,
          checkpoint: {
            mode: 'next',
            playerInstruction: instruction,
            partTitles,
          },
          persist: (result, model, generatedParts) =>
            repos.transaction(() => {
              const inserted = repos.pages.append(session.id, {
                player_instruction: instruction,
                generated_text: result.narrative_text,
                model_identifier: model,
                shared_context: sharedContext,
              });
              repos.pages.replaceParts(
                inserted.id,
                sharedContext,
                composedParts.map((prompt, idx) => ({
                  title: (partTitles[idx] ?? '').trim() || `Parte ${idx + 1}`,
                  prompt,
                  generated_text: generatedParts[idx] ?? '',
                })),
              );
              const page = repos.pages.get(inserted.id)!;
              const dialogue = turns.maybeCreateDialogue(session.id, result);
              repos.pendingWork.delete(session.id, 'composed');
              repos.pendingWork.delete(session.id, 'decompose');
              repos.sessions.setDraftPrompt(session.id, '');
              repos.sessions.touch(session.id);
              return { page, discarded: 0, dialogue };
            }),
        });
        return;
      }

      await turns.run(req, reply, {
        session,
        precedingPages,
        kind: 'narrative_next',
        request: buildNarratorRequest({
          session,
          archives,
          precedingPages,
          playerInstruction: instruction,
        }),
        persist: (result, model) =>
          repos.transaction(() => {
            const page = repos.pages.append(session.id, {
              player_instruction: instruction,
              generated_text: result.narrative_text,
              model_identifier: model,
            });
            const dialogue = turns.maybeCreateDialogue(session.id, result);
            repos.sessions.setDraftPrompt(session.id, '');
            repos.sessions.touch(session.id);
            return { page, discarded: 0, dialogue };
          }),
      });
    },
  );

  // --- Sub-partes de página composta --------------------------------------------------------
  app.get<{ Params: { id: string } }>(
    '/api/narrative/pages/:id/parts',
    { schema: { params: idParams } },
    async (req) => {
      const page = getPage(req.params.id);
      return {
        page_id: page.id,
        shared_context: page.shared_context,
        parts: repos.pages.listParts(page.id),
      };
    },
  );

  app.put<{ Params: { id: string }; Body: { parts: { id: string; generated_text: string }[] } }>(
    '/api/narrative/pages/:id/parts',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['parts'],
          additionalProperties: false,
          properties: {
            parts: {
              type: 'array',
              minItems: 1,
              maxItems: 12,
              items: {
                type: 'object',
                required: ['id', 'generated_text'],
                additionalProperties: false,
                properties: {
                  id: { type: 'string', minLength: 1 },
                  generated_text: { type: 'string', minLength: 1 },
                },
              },
            },
          },
        },
      },
    },
    async (req) => {
      const page = getPage(req.params.id);
      assertNotArchived(page, 'editadas');
      assertNotBusy(turns, page.session_id);
      const updated = repos.transaction(() => repos.pages.updatePartTexts(page.id, req.body.parts));
      if (!updated) {
        throw new HttpError(400, 'Sub-parte inválida ou página não possui partes salvas.');
      }
      repos.sessions.touch(page.session_id);
      audio.invalidate(page.id);
      ctx.events.publish(page.session_id, 'page_updated');
      return { page: audio.decorate([updated.page])[0], parts: updated.parts };
    },
  );

  // --- Edição direta (docs/narrador.md#edição-direta-na-unha) --------------------------------------------------------------
  app.put<{ Params: { id: string }; Body: { generated_text: string } }>(
    '/api/narrative/pages/:id',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['generated_text'],
          additionalProperties: false,
          properties: { generated_text: { type: 'string', minLength: 1 } },
        },
      },
    },
    async (req) => {
      const page = getPage(req.params.id);
      assertNotArchived(page, 'editadas');
      assertNotBusy(turns, page.session_id);
      const updated = repos.pages.updateText(page.id, req.body.generated_text)!;
      repos.sessions.touch(page.session_id);
      // O áudio consolidado narrava o texto antigo e é invalidado; os trechos continuam em cache para reuso incremental.
      audio.invalidate(page.id);
      ctx.events.publish(page.session_id, 'page_updated');
      return { page: audio.decorate([updated])[0] };
    },
  );

  // --- Regeneração com truncamento (docs/narrador.md#regeneração-com-truncamento) ------------------------------------------------
  app.post<{
    Params: { id: string };
    Body: {
      player_instruction: string;
      confirm_truncate?: boolean;
      composed_parts?: string[];
      composed_part_titles?: string[];
      composed_shared_context?: string;
      start_part_index?: number;
    };
  }>(
    '/api/narrative/pages/:id/regenerate',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['player_instruction'],
          additionalProperties: false,
          properties: {
            player_instruction: { type: 'string', minLength: 1, maxLength: 20000 },
            confirm_truncate: { type: 'boolean' },
            composed_parts: composedPartsSchema,
            composed_part_titles: composedPartTitlesSchema,
            composed_shared_context: { type: 'string', maxLength: 20000 },
            start_part_index: { type: 'integer', minimum: 1, maximum: 13 },
          },
        },
      },
    },
    async (req, reply) => {
      const page = getPage(req.params.id);
      assertNotArchived(page, 'regeneradas');
      if (page.kind === 'dialogue') {
        throw new HttpError(409, 'Páginas de diálogo não têm prompt para re-gerar. Use “Refazer diálogo” ou edite o texto.');
      }
      const session = getSession(page.session_id);
      checkNoActiveDialogue(session.id);

      const active = repos.pages.listActive(session.id);
      const following = active.filter((b) => b.order_index > page.order_index);
      if (following.length > 0 && req.body.confirm_truncate !== true) {
        // Regra de ramificação (docs/narrador.md#regeneração-com-truncamento): a API só descarta o futuro com confirmação explícita.
        return reply.code(409).send({
          error: `Alterar esta página descartará ${following.length} ${following.length === 1 ? 'página posterior' : 'páginas posteriores'}. Confirme para continuar.`,
          code: 'truncation_required',
          pages_to_discard: following.length,
        });
      }
      const instruction = req.body.player_instruction;
      const composedParts = req.body.composed_parts?.map((p) => p.trim()).filter((p) => p.length > 0);
      if (req.body.composed_parts && (!composedParts || composedParts.length < 2)) {
        throw new HttpError(400, 'Informe ao menos 2 partes não vazias para a página composta.');
      }

      const precedingPages = active.filter((b) => b.order_index < page.order_index);
      const archives = repos.archives.list(session.id);
      const sharedContext = (req.body.composed_shared_context ?? '').trim();
      const partTitles = req.body.composed_part_titles ?? [];

      if (composedParts) {
        const startPartIndex = req.body.start_part_index ?? 1;
        if (startPartIndex > composedParts.length + 1) {
          throw new HttpError(400, 'Índice inicial de cascata inválido para a quantidade de partes informada.');
        }
        let preservedParts: string[] = [];
        if (startPartIndex > 1) {
          const existingParts = repos.pages.listParts(page.id);
          const preserveCount = Math.min(startPartIndex - 1, composedParts.length);
          if (existingParts.length < preserveCount) {
            throw new HttpError(
              400,
              'A página não possui partes anteriores salvas suficientes para retomar a partir deste índice.',
            );
          }
          preservedParts = existingParts.slice(0, preserveCount).map((p) => p.generated_text);
        }

        await turns.runComposed(req, reply, {
          session,
          archives,
          precedingPages,
          parts: composedParts,
          sharedContext,
          preservedParts,
          checkpoint: {
            mode: 'regenerate',
            targetPageId: page.id,
            playerInstruction: instruction,
            partTitles,
            laterCount: following.length,
          },
          meta: { replace_id: page.id },
          persist: (result, model, generatedParts) => {
            const outcome = repos.transaction(() => {
              const discarded = repos.pages.deleteAfter(session.id, page.order_index);
              repos.pages.replaceGeneration(page.id, {
                player_instruction: instruction,
                generated_text: result.narrative_text,
                model_identifier: model,
                shared_context: sharedContext,
              });
              repos.pages.replaceParts(
                page.id,
                sharedContext,
                composedParts.map((prompt, idx) => ({
                  title: (partTitles[idx] ?? '').trim() || `Parte ${idx + 1}`,
                  prompt,
                  generated_text: generatedParts[idx] ?? '',
                })),
              );
              const updated = repos.pages.get(page.id)!;
              repos.audio.delete(page.id);
              const dialogue = turns.maybeCreateDialogue(session.id, result);
              repos.pendingWork.delete(session.id, 'composed');
              repos.pendingWork.delete(session.id, 'decompose');
              repos.sessions.touch(session.id);
              return { page: updated, discarded, dialogue };
            });
            audio.cancelMany([page.id, ...following.map((p) => p.id)]);
            repos.audio.reclaim();
            return outcome;
          },
        });
        return;
      }

      await turns.run(req, reply, {
        session,
        precedingPages,
        kind: 'narrative_regenerate',
        meta: { replace_id: page.id },
        // O corpus de regeneração contém apenas as páginas ativas ANTERIORES a K.
        request: buildNarratorRequest({
          session,
          archives,
          precedingPages,
          playerInstruction: instruction,
        }),
        // Só chega aqui depois de a IA responder com sucesso: o DELETE e o UPDATE ocorrem
        // numa única transação, então uma falha de geração nunca apaga dados (docs/narrador.md#regeneração-com-truncamento).
        persist: (result, model) => {
          const outcome = repos.transaction(() => {
            const discarded = repos.pages.deleteAfter(session.id, page.order_index);
            repos.pages.clearParts(page.id);
            const updated = repos.pages.replaceGeneration(page.id, {
              player_instruction: instruction,
              generated_text: result.narrative_text,
              model_identifier: model,
              shared_context: '',
            })!;
            // Páginas posteriores caem por CASCADE; esta continua (mesmo id), então o áudio
            // dela é apagado explicitamente.
            repos.audio.delete(page.id);
            const dialogue = turns.maybeCreateDialogue(session.id, result);
            repos.sessions.touch(session.id);
            return { page: updated, discarded, dialogue };
          });
          audio.cancelMany([page.id, ...following.map((p) => p.id)]);
          repos.audio.reclaim();
          return outcome;
        },
      });
    },
  );

  // --- Narrar uma página de diálogo crua ---------------------------------------------------------
  // Páginas de diálogo com a transcrição crua (as antigas e as que caíram no fallback) ganham a prosa em
  // volta das falas, que ficam literais. Não toca nas páginas seguintes: o diálogo continua igual.
  app.post<{ Params: { id: string } }>(
    '/api/narrative/pages/:id/narrate-dialogue',
    { schema: { params: idParams } },
    async (req, reply) => {
      const page = getPage(req.params.id);
      assertNotArchived(page, 'narradas');
      if (page.kind !== 'dialogue') throw new HttpError(409, 'Só páginas de diálogo podem ser narradas.');
      if (!page.raw_dialogue) throw new HttpError(409, 'Esta página de diálogo já foi narrada.');
      if (parseDialoguePage(page.generated_text).length === 0) {
        throw new HttpError(409, 'A página não tem falas para narrar.');
      }
      const session = getSession(page.session_id);
      checkNoActiveDialogue(session.id);
      const rawTranscript = page.generated_text;
      await turns.runDialoguePage(req, reply, {
        session,
        rawTranscript,
        kind: 'dialogue_narrate',
        meta: { replace_id: page.id, keep_later: true },
        // O contexto é a história até a página (as seguintes continuam como estão, sem entrar no pedido).
        precedingPages: repos.pages.listActive(session.id).filter((p) => p.order_index < page.order_index),
        fallbackToRaw: false,
        persist: (text, model) => {
          const outcome = repos.transaction(() => {
            const updated = repos.pages.replaceGeneration(page.id, {
              player_instruction: rawTranscript,
              generated_text: text,
              model_identifier: model,
              raw_dialogue: false,
            })!;
            repos.audio.delete(page.id); // o áudio lia a transcrição crua
            repos.sessions.touch(session.id);
            return { page: updated, discarded: 0, narration: 'narrated' as const };
          });
          audio.cancelMany([page.id]);
          repos.audio.reclaim();
          return outcome;
        },
      });
    },
  );

  // --- Refazer um diálogo (não destrutivo) ------------------------------------------------------
  // Abre um novo diálogo ativo com a mesma persona. A página só é substituída (e as seguintes só são
  // descartadas) quando esse diálogo for encerrado; descartá-lo não altera nada.
  app.post<{ Params: { id: string }; Body: { confirm_truncate?: boolean } }>(
    '/api/narrative/pages/:id/redo-dialogue',
    {
      schema: {
        params: idParams,
        body: { type: 'object', additionalProperties: false, properties: { confirm_truncate: { type: 'boolean' } } },
      },
    },
    async (req, reply) => {
      const page = getPage(req.params.id);
      assertNotArchived(page, 'refeitas');
      if (page.kind !== 'dialogue') throw new HttpError(409, 'Só páginas de diálogo podem ser refeitas.');
      const session = getSession(page.session_id);
      checkNoActiveDialogue(session.id);
      assertNotBusy(turns, session.id);
      const previous = repos.dialogues.getByPage(page.id);
      if (!previous) throw new HttpError(409, 'Esta página não guarda a persona do NPC; não é possível refazer o diálogo.');

      const following = repos.pages.listActive(session.id).filter((p) => p.order_index > page.order_index);
      if (following.length > 0 && req.body?.confirm_truncate !== true) {
        return reply.code(409).send({
          error: `Ao encerrar o novo diálogo, ${following.length === 1 ? 'a página posterior será descartada' : `as ${following.length} páginas posteriores serão descartadas`}. Confirme para continuar.`,
          code: 'truncation_required',
          pages_to_discard: following.length,
        });
      }
      const prevParticipants = repos.dialogues.listParticipants(previous.id).map((p) => ({
        npc_name: p.npc_name,
        dynamic_system_prompt: p.dynamic_system_prompt,
      }));
      const dialogue = repos.dialogues.create(session.id, previous.npc_name, previous.dynamic_system_prompt, {
        playerName: previous.player_name,
        redoPageId: page.id,
        participants: prevParticipants,
      });
      ctx.events.publish(session.id, 'dialogue_updated');
      return reply.code(201).send({
        dialogue: publicDialogue(dialogue, repos.dialogues.listParticipants(dialogue.id)),
        messages: [],
      });
    },
  );

  // --- Ramificar a partir daqui (docs/narrador.md#ramificar) -------------------------------------------------------
  // Mantém a página K como ponto final da história, descartando K+1…N, sem chamar a IA.
  app.post<{ Params: { id: string }; Body: { confirm_truncate?: boolean } }>(
    '/api/narrative/pages/:id/branch',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { confirm_truncate: { type: 'boolean' } },
        },
      },
    },
    async (req, reply) => {
      const page = getPage(req.params.id);
      assertNotArchived(page, 'ponto de ramificação');
      const session = getSession(page.session_id);
      checkNoActiveDialogue(session.id);
      assertNotBusy(turns, session.id);

      const following = repos.pages.listActive(session.id).filter((b) => b.order_index > page.order_index);
      if (following.length > 0 && req.body?.confirm_truncate !== true) {
        return reply.code(409).send({
          error: `Ramificar a partir daqui descartará ${following.length} ${following.length === 1 ? 'página posterior' : 'páginas posteriores'}. Confirme para continuar.`,
          code: 'truncation_required',
          pages_to_discard: following.length,
        });
      }
      const discarded = repos.transaction(() => {
        const n = repos.pages.deleteAfter(session.id, page.order_index);
        repos.sessions.touch(session.id);
        return n;
      });
      // Os áudios das páginas descartadas já foram para o lixo (CASCADE); falta parar os jobs.
      audio.cancelMany(following.map((p) => p.id));
      repos.audio.reclaim();
      ctx.events.publish(session.id, 'page_updated');
      return { discarded, last_page_id: page.id };
    },
  );
}

