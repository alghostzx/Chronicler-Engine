import type { FastifyInstance } from 'fastify';
import { cleanSpeakerName } from '../ai/narratorSchema.js';
import { HttpError, type AppContext } from '../context.js';
import type { DialogueSession } from '../db/types.js';
import { assertNoActiveDialogue, assertNotBusy, idParams, requireSession } from './common.js';
import {
  concludeDialogue,
  editParticipantBrain,
  executeDialogueRound,
  generateParticipantBrain,
  prepareDialogueBrains,
  publicDialogue,
  type DialogueRoundBody,
} from './dialogueService.js';

export { publicDialogue } from './dialogueService.js';

const participantParams = {
  type: 'object',
  required: ['id', 'participantId'],
  properties: {
    id: { type: 'string', minLength: 1 },
    participantId: { type: 'string', minLength: 1 },
  },
};

export function registerDialogueRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { repos, turns } = ctx;

  const requireActiveDialogue = (id: string): DialogueSession => {
    const dialogue = repos.dialogues.get(id);
    if (!dialogue) throw new HttpError(404, 'Diálogo não encontrado.');
    if (dialogue.status !== 'active') throw new HttpError(409, 'Este diálogo já foi encerrado.');
    return dialogue;
  };

  // --- Abertura manual do Modo Diálogo (sem passar pelo Narrador) ---------------------------------------------------
  app.post<{ Params: { id: string }; Body?: { player_name?: string } | null }>(
    '/api/sessions/:id/dialogue/start',
    {
      schema: {
        params: idParams,
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            player_name: { type: 'string', maxLength: 120 },
          },
        },
      },
    },
    async (req, reply) => {
      const session = requireSession(repos, req.params.id);
      assertNoActiveDialogue(repos, session.id);
      assertNotBusy(turns, session.id);
      const activePages = repos.pages.listActive(session.id);
      if (activePages.length === 0) {
        throw new HttpError(409, 'É preciso ao menos 1 página na crônica para iniciar o Modo Diálogo.');
      }
      const requestedPlayer = req.body?.player_name ? cleanSpeakerName(req.body.player_name) : undefined;
      const playerName = requestedPlayer ?? repos.dialogues.lastPlayerName(session.id);
      const dialogue = repos.dialogues.create(session.id, '', '', { playerName });
      ctx.events.publish(session.id, 'dialogue_updated');
      return reply.code(201).send({
        dialogue: publicDialogue(dialogue, repos.dialogues.listParticipants(dialogue.id)),
        messages: [],
      });
    },
  );

  // --- Reconexão pós-reload (docs/modo-dialogo.md#ativação) ---------------------------------------------------------
  app.get<{ Params: { id: string } }>(
    '/api/sessions/:id/dialogue/active',
    { schema: { params: idParams } },
    async (req) => {
      requireSession(repos, req.params.id);
      const dialogue = repos.dialogues.getActive(req.params.id);
      return {
        dialogue: dialogue ? publicDialogue(dialogue, repos.dialogues.listParticipants(dialogue.id)) : null,
        messages: dialogue ? repos.dialogues.listMessages(dialogue.id) : [],
      };
    },
  );

  // --- Troca de mensagens e rodada de turnos (docs/api.md#diálogo) --------------------------------------------------
  app.post<{ Params: { id: string }; Body: DialogueRoundBody }>(
    '/api/dialogue/:id/message',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            message: { type: 'string', maxLength: 10000 },
            pass_turn: { type: 'boolean' },
            retry_pending: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      const dialogue = requireActiveDialogue(req.params.id);
      const session = requireSession(repos, dialogue.session_id);
      return executeDialogueRound(ctx, req, reply, dialogue, session);
    },
  );

  // --- Preparação inicial dos cérebros com Direção Autoral ----------------------------------------------------------
  app.post<{
    Params: { id: string };
    Body?: { participants?: { npc_name: string; hint?: string }[]; player_name?: string } | null;
  }>(
    '/api/dialogue/:id/prepare-brains',
    {
      schema: {
        params: idParams,
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            player_name: { type: 'string', maxLength: 120 },
            participants: {
              type: 'array',
              minItems: 1,
              maxItems: 10,
              items: {
                type: 'object',
                required: ['npc_name'],
                additionalProperties: false,
                properties: {
                  npc_name: { type: 'string', minLength: 1, maxLength: 120 },
                  hint: { type: 'string', maxLength: 4000 },
                },
              },
            },
          },
        },
      },
    },
    async (req) => {
      const dialogue = requireActiveDialogue(req.params.id);
      const session = requireSession(repos, dialogue.session_id);
      return prepareDialogueBrains(ctx, req.log, dialogue, session, req.body?.participants, req.body?.player_name);
    },
  );

  // --- Gerenciamento de participantes e cérebros no diálogo ativo ---------------------------------------------------
  app.post<{ Params: { id: string }; Body: { npc_name: string; dynamic_system_prompt: string } }>(
    '/api/dialogue/:id/participants',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['npc_name', 'dynamic_system_prompt'],
          additionalProperties: false,
          properties: {
            npc_name: { type: 'string', minLength: 1, maxLength: 120 },
            dynamic_system_prompt: { type: 'string', minLength: 1, maxLength: 20000 },
          },
        },
      },
    },
    async (req, reply) => {
      const dialogue = requireActiveDialogue(req.params.id);
      if (turns.isBusy(dialogue.session_id) || turns.isBusy(`d:${dialogue.id}`)) {
        throw new HttpError(409, 'Aguarde a resposta em andamento antes de alterar os participantes.');
      }
      const npcName = cleanSpeakerName(req.body.npc_name);
      const prompt = req.body.dynamic_system_prompt.trim();
      if (!npcName || prompt.length === 0) {
        throw new HttpError(400, 'Informe o nome e o cérebro (persona) do personagem.');
      }
      const participant = repos.dialogues.addParticipant(dialogue.id, npcName, prompt);
      repos.pendingWork.delete(dialogue.session_id, 'npc_brain');
      ctx.events.publish(dialogue.session_id, 'dialogue_updated');
      const updated = repos.dialogues.get(dialogue.id)!;
      return reply.code(201).send({
        participant,
        dialogue: publicDialogue(updated, repos.dialogues.listParticipants(dialogue.id)),
      });
    },
  );

  app.put<{
    Params: { id: string; participantId: string };
    Body: { npc_name?: string; dynamic_system_prompt?: string };
  }>(
    '/api/dialogue/:id/participants/:participantId',
    {
      schema: {
        params: participantParams,
        body: {
          type: 'object',
          minProperties: 1,
          additionalProperties: false,
          properties: {
            npc_name: { type: 'string', minLength: 1, maxLength: 120 },
            dynamic_system_prompt: { type: 'string', minLength: 1, maxLength: 20000 },
          },
        },
      },
    },
    async (req) => {
      const dialogue = requireActiveDialogue(req.params.id);
      if (turns.isBusy(dialogue.session_id) || turns.isBusy(`d:${dialogue.id}`)) {
        throw new HttpError(409, 'Aguarde a resposta em andamento antes de alterar o personagem.');
      }
      const existing = repos.dialogues.getParticipant(req.params.participantId);
      if (!existing || existing.dialogue_session_id !== dialogue.id) {
        throw new HttpError(404, 'Participante não encontrado neste diálogo.');
      }
      const patch: { npc_name?: string; dynamic_system_prompt?: string } = {};
      if (req.body.npc_name !== undefined) {
        const cleaned = cleanSpeakerName(req.body.npc_name);
        if (!cleaned) throw new HttpError(400, 'O nome do personagem não pode ser vazio.');
        patch.npc_name = cleaned;
      }
      if (req.body.dynamic_system_prompt !== undefined) {
        const trimmed = req.body.dynamic_system_prompt.trim();
        if (trimmed.length === 0) throw new HttpError(400, 'O cérebro do personagem não pode ser vazio.');
        patch.dynamic_system_prompt = trimmed;
      }
      const participant = repos.dialogues.updateParticipant(existing.id, patch)!;
      repos.pendingWork.delete(dialogue.session_id, 'npc_brain');
      ctx.events.publish(dialogue.session_id, 'dialogue_updated');
      const updated = repos.dialogues.get(dialogue.id)!;
      return {
        participant,
        dialogue: publicDialogue(updated, repos.dialogues.listParticipants(dialogue.id)),
        messages: repos.dialogues.listMessages(dialogue.id),
      };
    },
  );

  app.delete<{ Params: { id: string; participantId: string } }>(
    '/api/dialogue/:id/participants/:participantId',
    { schema: { params: participantParams } },
    async (req) => {
      const dialogue = requireActiveDialogue(req.params.id);
      if (turns.isBusy(dialogue.session_id) || turns.isBusy(`d:${dialogue.id}`)) {
        throw new HttpError(409, 'Aguarde a resposta em andamento antes de remover um participante.');
      }
      const existing = repos.dialogues.getParticipant(req.params.participantId);
      if (!existing || existing.dialogue_session_id !== dialogue.id) {
        throw new HttpError(404, 'Participante não encontrado neste diálogo.');
      }
      const all = repos.dialogues.listParticipants(dialogue.id);
      if (all.length <= 1) {
        throw new HttpError(409, 'O diálogo precisa manter ao menos um personagem participante.');
      }
      repos.dialogues.removeParticipant(existing.id);
      ctx.events.publish(dialogue.session_id, 'dialogue_updated');
      const updated = repos.dialogues.get(dialogue.id)!;
      return {
        dialogue: publicDialogue(updated, repos.dialogues.listParticipants(dialogue.id)),
      };
    },
  );

  app.post<{
    Params: { id: string };
    Body: { npc_name: string; hint?: string; participant_id?: string; mode?: 'create' | 'edit' };
  }>(
    '/api/dialogue/:id/participants/generate-brain',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['npc_name'],
          additionalProperties: false,
          properties: {
            npc_name: { type: 'string', minLength: 1, maxLength: 120 },
            hint: { type: 'string', maxLength: 4000 },
            participant_id: { type: 'string', minLength: 1 },
            mode: { type: 'string', enum: ['create', 'edit'] },
          },
        },
      },
    },
    async (req) => {
      const dialogue = requireActiveDialogue(req.params.id);
      const session = requireSession(repos, dialogue.session_id);
      return generateParticipantBrain(ctx, req.log, dialogue, session, req.body.npc_name, req.body.hint, {
        participantId: req.body.participant_id,
        mode: req.body.mode,
      });
    },
  );

  app.post<{
    Params: { id: string };
    Body: { npc_name: string; current_brain: string; hint?: string; participant_id?: string };
  }>(
    '/api/dialogue/:id/participants/edit-brain',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['npc_name', 'current_brain'],
          additionalProperties: false,
          properties: {
            npc_name: { type: 'string', minLength: 1, maxLength: 120 },
            current_brain: { type: 'string', minLength: 1, maxLength: 20000 },
            hint: { type: 'string', maxLength: 4000 },
            participant_id: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (req) => {
      const dialogue = requireActiveDialogue(req.params.id);
      const session = requireSession(repos, dialogue.session_id);
      return editParticipantBrain(
        ctx,
        req.log,
        dialogue,
        session,
        req.body.npc_name,
        req.body.current_brain,
        req.body.hint,
        { participantId: req.body.participant_id },
      );
    },
  );

  // --- Encerramento: a conversa vira uma página narrada -------------------------------------------------------------
  app.post<{ Params: { id: string } }>(
    '/api/dialogue/:id/conclude',
    { schema: { params: idParams } },
    async (req, reply) => {
      const dialogue = requireActiveDialogue(req.params.id);
      const session = requireSession(repos, dialogue.session_id);
      repos.pendingWork.delete(session.id, 'npc_brain');
      await concludeDialogue(ctx, req, reply, dialogue, session);
    },
  );

  // --- Cancelamento (extensão do design: evita diálogo "preso" por gatilho indesejado) ----------
  app.post<{ Params: { id: string } }>(
    '/api/dialogue/:id/cancel',
    { schema: { params: idParams } },
    async (req, reply) => {
      const dialogue = requireActiveDialogue(req.params.id);
      if (turns.isBusy(dialogue.session_id) || turns.isBusy(`d:${dialogue.id}`)) {
        throw new HttpError(409, 'Há uma operação em andamento neste diálogo.');
      }
      repos.pendingWork.delete(dialogue.session_id, 'npc_brain');
      repos.dialogues.delete(dialogue.id);
      ctx.events.publish(dialogue.session_id, 'dialogue_updated');
      return reply.code(204).send();
    },
  );
}
