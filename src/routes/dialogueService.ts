import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import {
  buildNpcBrainEditRequest,
  buildNpcBrainRequest,
  buildNpcRequest,
  formatDialoguePage,
  parseNpcBrainResponse,
  parseNpcReply,
} from '../ai/dialogue.js';
import type { GeminiGateway, GenerateRequest } from '../ai/gateway.js';
import { cleanSpeakerName } from '../ai/narratorSchema.js';
import { HttpError, type AppContext } from '../context.js';
import type { Repositories } from '../db/index.js';
import { formatParticipantsNames } from '../db/repositories/dialogues.js';
import type { DialogueMessage, DialogueParticipant, DialogueSession, Page, Session } from '../db/types.js';
import { JobCancelledError } from './jobManager.js';
import { friendlyError } from './turnRunner.js';

/** Visão pública do diálogo, incluindo a lista ordenada de NPCs participantes e seus cérebros (`dynamic_system_prompt`). */
export function publicDialogue(d: DialogueSession, participants: DialogueParticipant[] = []) {
  const pendingId = d.pending_participant_id ?? null;
  const pendingNpc = pendingId ? participants.find((p) => p.id === pendingId)?.npc_name ?? null : null;
  return {
    id: d.id,
    session_id: d.session_id,
    npc_name: d.npc_name,
    player_name: d.player_name,
    status: d.status,
    redo_page_id: d.redo_page_id,
    pending_participant_id: pendingId,
    pending_npc_name: pendingNpc,
    created_at: d.created_at,
    participants,
  };
}

/** Resolve as páginas ativas que precedem o diálogo (considerando `redo_page_id` quando for um "Refazer"). */
export function resolvePrecedingPages(
  repos: Repositories,
  sessionId: string,
  redoPageId: string | null,
): Page[] {
  const activePages = repos.pages.listActive(sessionId);
  const redo = redoPageId ? repos.pages.get(redoPageId) : undefined;
  return redo ? activePages.filter((p) => p.order_index < redo.order_index) : activePages;
}

/** Executa uma chamada de geração/edição de cérebro de NPC e faz o parse da resposta. */
export async function streamBrainPrompt(
  gateway: GeminiGateway,
  generateReq: GenerateRequest,
  log: FastifyBaseLogger,
  logMessage: string,
  errorTarget: string,
): Promise<string> {
  let raw = '';
  try {
    for await (const fragment of gateway.streamGenerate(generateReq)) raw += fragment;
    return parseNpcBrainResponse(raw);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    log.error({ err }, logMessage);
    throw new HttpError(502, friendlyError(err).replace('narrativa', errorTarget));
  }
}

export interface DialogueRoundBody {
  message?: string;
  pass_turn?: boolean;
  retry_pending?: boolean;
}

/** Executa uma rodada de turnos do diálogo (SSE ou JSON), incluindo retry de turno pendente. */
export async function executeDialogueRound(
  ctx: AppContext,
  req: FastifyRequest<{ Params: { id: string }; Body: DialogueRoundBody }>,
  reply: FastifyReply,
  dialogue: DialogueSession,
  session: Session,
) {
  const { repos, turns } = ctx;
  const busyMsg =
    repos.dialogues.listParticipants(dialogue.id).length > 1
      ? 'Aguarde a resposta anterior dos personagens.'
      : 'Aguarde a resposta anterior do NPC.';

  if (turns.isBusy(session.id)) {
    throw new HttpError(409, busyMsg);
  }
  const gateway = ctx.gatewayProvider();
  const model = await ctx.models.resolve(session);
  const retryPending = req.body.retry_pending === true;
  const passTurn = req.body.pass_turn === true;
  const message = typeof req.body.message === 'string' ? req.body.message.trim() : '';

  if (retryPending) {
    if (!dialogue.pending_participant_id) {
      throw new HttpError(409, 'Não há turno pendente para tentar novamente.');
    }
  } else if (!passTurn && message.length === 0) {
    throw new HttpError(400, 'A mensagem não pode ser vazia.');
  }

  const participants = repos.dialogues.listParticipants(dialogue.id);
  const effectiveParticipants: DialogueParticipant[] =
    participants.length > 0
      ? participants
      : [
          {
            id: `${dialogue.id}-p1`,
            dialogue_session_id: dialogue.id,
            order_index: 1,
            npc_name: dialogue.npc_name,
            dynamic_system_prompt: dialogue.dynamic_system_prompt,
            created_at: dialogue.created_at,
          },
        ];

  if (effectiveParticipants.some((p) => p.dynamic_system_prompt.trim().length === 0)) {
    throw new HttpError(409, 'Gere os cérebros dos personagens antes de iniciar a conversa.');
  }

  let startIdx = 0;
  if (retryPending) {
    startIdx = effectiveParticipants.findIndex((p) => p.id === dialogue.pending_participant_id);
    if (startIdx < 0) {
      repos.dialogues.setPendingTurn(dialogue.id, null, false);
      throw new HttpError(409, 'O personagem cujo turno falhou não está mais na conversa.');
    }
  }

  const wantsSse = typeof req.headers.accept === 'string' && req.headers.accept.includes('text/event-stream');

  let playerMsg: DialogueMessage | null = null;
  if (!retryPending && !passTurn) {
    playerMsg = repos.dialogues.addMessage(dialogue.id, 'player', message);
  }

  const allNames = effectiveParticipants.map((p) => p.npc_name);
  const basePassTurn = retryPending ? Boolean(dialogue.pending_pass_turn) : passTurn;

  let currentParticipant: DialogueParticipant = effectiveParticipants[startIdx]!;
  const job = turns.jobs.start(session.id, 'dialogue_message', {
    meta: { dialogue_id: dialogue.id },
    busyMessage: busyMsg,
    formatError: (err) => {
      req.log.error({ err, npc: currentParticipant.npc_name }, 'Falha na resposta do NPC');
      return friendlyError(err).replace(
        'narrativa',
        effectiveParticipants.length > 1 ? `resposta de ${currentParticipant.npc_name}` : 'resposta do NPC',
      );
    },
    errorMeta: () => ({
      pending_participant_id: currentParticipant.id,
      pending_npc_name: currentParticipant.npc_name,
    }),
    run: async (handle) => {
      if (playerMsg) {
        handle.emit('player_turn', { message: playerMsg });
      }
      const npcMsgs: DialogueMessage[] = [];
      let anyWantsToEnd = false;

      for (let i = startIdx; i < effectiveParticipants.length; i++) {
        if (handle.signal.aborted) throw new JobCancelledError();
        const p = effectiveParticipants[i]!;
        currentParticipant = p;
        const isLast = i === effectiveParticipants.length - 1;
        const effectivePassTurn = basePassTurn && npcMsgs.length === 0;
        repos.dialogues.setPendingTurn(dialogue.id, p.id, effectivePassTurn);

        handle.emit('status', {
          npc_name: p.npc_name,
          participant_id: p.id,
          index: i + 1,
          total: effectiveParticipants.length,
        });

        const currentHistory = repos.dialogues.listMessages(dialogue.id);
        const allowPassTurn = effectiveParticipants.length > 1 && !(isLast && npcMsgs.length === 0);

        const isClassicSingleNpc =
          effectiveParticipants.length === 1 &&
          !effectivePassTurn &&
          !allowPassTurn &&
          currentHistory.at(-1)?.sender === 'player';

        const generateReq = isClassicSingleNpc
          ? buildNpcRequest({
              model,
              dialogue: {
                npc_name: p.npc_name,
                dynamic_system_prompt: p.dynamic_system_prompt,
                player_name: dialogue.player_name,
              },
              messages: currentHistory.slice(0, -1),
              playerMessage: currentHistory.at(-1)!.content,
            })
          : buildNpcRequest({
              model,
              dialogue,
              messages: currentHistory,
              passTurn: effectivePassTurn,
              participant: p,
              otherParticipants: allNames,
              allowPassTurn,
            });

        let raw = '';
        for await (const fragment of gateway.streamGenerate({ ...generateReq, signal: handle.signal })) {
          raw += fragment;
        }
        if (handle.signal.aborted) throw new JobCancelledError();

        const npc = parseNpcReply(raw, { allowPassTurn });
        if (npc.pass_turn) continue;

        const savedNpcMsg = repos.dialogues.addMessage(dialogue.id, 'npc', npc.reply, p.npc_name);
        npcMsgs.push(savedNpcMsg);
        if (npc.end_conversation) anyWantsToEnd = true;

        handle.emit('npc_turn', {
          message: savedNpcMsg,
          npc_wants_to_end: anyWantsToEnd,
        });
      }

      repos.dialogues.setPendingTurn(dialogue.id, null, false);
      return {
        result: {
          player_message: playerMsg,
          npc_message: npcMsgs[0] ?? null,
          npc_messages: npcMsgs,
          npc_wants_to_end: anyWantsToEnd,
        },
        doneData: {
          npc_wants_to_end: anyWantsToEnd,
          pending_participant_id: null,
          pending_npc_name: null,
        },
      };
    },
  });

  if (wantsSse) {
    await turns.jobs.attachSse(session.id, req, reply, { job, replay: true });
    return;
  }
  return turns.jobs.waitForResult(job);
}

/** Prepara em lote os cérebros dos participantes iniciais com Direção Autoral opcional. */
export async function prepareDialogueBrains(
  ctx: AppContext,
  log: FastifyBaseLogger,
  dialogue: DialogueSession,
  session: Session,
  requestedParticipants?: { npc_name: string; hint?: string }[],
  requestedPlayerName?: string,
) {
  const { repos, turns } = ctx;
  if (turns.isBusy(session.id)) {
    throw new HttpError(409, 'Há uma operação em andamento nesta sessão.');
  }
  const effectivePlayerName =
    requestedPlayerName !== undefined
      ? (cleanSpeakerName(requestedPlayerName) ?? null)
      : dialogue.player_name;
  if (requestedPlayerName !== undefined && effectivePlayerName !== dialogue.player_name) {
    repos.dialogues.setPlayerName(dialogue.id, effectivePlayerName);
  }
  const rawEntries =
    requestedParticipants && requestedParticipants.length > 0
      ? requestedParticipants
      : repos.dialogues.listParticipants(dialogue.id).map((p) => ({ npc_name: p.npc_name, hint: undefined }));

  const entries: { npc_name: string; hint?: string }[] = [];
  for (const item of rawEntries) {
    const cleaned = cleanSpeakerName(item.npc_name);
    if (cleaned && !entries.some((e) => e.npc_name === cleaned)) {
      entries.push({ npc_name: cleaned, ...(item.hint?.trim() ? { hint: item.hint.trim() } : {}) });
    }
  }
  if (entries.length === 0) {
    throw new HttpError(400, 'Informe ao menos um personagem com nome válido.');
  }

  const gateway = ctx.gatewayProvider();
  const model = await ctx.models.resolve(session);
  const archives = repos.archives.list(session.id);
  const precedingPages = resolvePrecedingPages(repos, session.id, dialogue.redo_page_id);
  const messages = repos.dialogues.listMessages(dialogue.id);
  const summaryName = formatParticipantsNames(entries.map((e) => e.npc_name));
  const allParticipants = entries.map((e) => ({ npc_name: e.npc_name }));

  const job = turns.jobs.start(session.id, 'dialogue_prepare_brains', {
    meta: { dialogue_id: dialogue.id },
    formatError: (err) => {
      log.error({ err }, 'Falha ao preparar os cérebros do diálogo');
      return friendlyError(err).replace('narrativa', 'persona dos personagens');
    },
    run: async (handle) => {
      handle.emit('start', { model, job_id: handle.id, kind: handle.kind });
      const generated: { npc_name: string; dynamic_system_prompt: string }[] = [];
      for (let i = 0; i < entries.length; i++) {
        if (handle.signal.aborted) throw new JobCancelledError();
        const entry = entries[i]!;
        handle.emit('status', {
          phase: 'prepare_brains',
          npc_name: entry.npc_name,
          index: i + 1,
          total: entries.length,
          message: `Preparando cérebro de ${entry.npc_name} (${i + 1} de ${entries.length})…`,
        });
        const generateReq = buildNpcBrainRequest({
          model,
          session,
          archives,
          precedingPages,
          dialogue: { npc_name: summaryName, player_name: effectivePlayerName },
          participants: allParticipants,
          messages,
          npcName: entry.npc_name,
          hint: entry.hint,
          disableCache: entries.length <= 1,
        });
        const dynamic_system_prompt = await streamBrainPrompt(
          gateway,
          { ...generateReq, signal: handle.signal },
          log,
          'Falha ao preparar os cérebros do diálogo',
          'persona dos personagens',
        );
        generated.push({ npc_name: entry.npc_name, dynamic_system_prompt });
      }
      if (handle.signal.aborted) throw new JobCancelledError();

      const saved = repos.dialogues.replaceParticipants(dialogue.id, generated);
      const updated = repos.dialogues.get(dialogue.id)!;
      return { result: { dialogue: publicDialogue(updated, saved) } };
    },
  });

  return turns.jobs.waitForResult(job);
}

/** Gera um cérebro de NPC do zero (assíncrono + persistido em `session_pending_work`). */
export async function generateParticipantBrain(
  ctx: AppContext,
  log: FastifyBaseLogger,
  dialogue: DialogueSession,
  session: Session,
  rawNpcName: string,
  hint?: string,
  opts?: { participantId?: string; mode?: 'create' | 'edit' },
): Promise<{ dynamic_system_prompt: string }> {
  const npcName = cleanSpeakerName(rawNpcName);
  if (!npcName) throw new HttpError(400, 'Informe o nome do personagem para gerar o cérebro.');
  const gateway = ctx.gatewayProvider();
  const model = await ctx.models.resolve(session);
  const generateReq = buildNpcBrainRequest({
    model,
    session,
    archives: ctx.repos.archives.list(session.id),
    precedingPages: resolvePrecedingPages(ctx.repos, session.id, dialogue.redo_page_id),
    dialogue,
    participants: ctx.repos.dialogues.listParticipants(dialogue.id),
    messages: ctx.repos.dialogues.listMessages(dialogue.id),
    npcName,
    hint,
    disableCache: true,
  });
  const brainMode = opts?.mode ?? (opts?.participantId ? 'edit' : 'create');

  const job = ctx.turns.jobs.start(session.id, 'dialogue_generate_brain', {
    retainOnComplete: true,
    meta: {
      dialogue_id: dialogue.id,
      npc_name: npcName,
      ...(opts?.participantId ? { participant_id: opts.participantId } : {}),
      brain_mode: brainMode,
    },
    formatError: (err) => {
      log.error({ err }, 'Falha ao gerar o cérebro do NPC');
      return friendlyError(err).replace('narrativa', 'persona do NPC');
    },
    run: async (handle) => {
      handle.emit('start', { model, job_id: handle.id, kind: handle.kind });
      const dynamic_system_prompt = await streamBrainPrompt(
        gateway,
        { ...generateReq, signal: handle.signal },
        log,
        'Falha ao gerar o cérebro do NPC',
        'persona do NPC',
      );
      ctx.repos.pendingWork.upsert(session.id, 'npc_brain', {
        dialogue_id: dialogue.id,
        mode: brainMode,
        ...(opts?.participantId ? { participant_id: opts.participantId } : {}),
        npc_name: npcName,
        ...(hint?.trim() ? { hint: hint.trim() } : {}),
        generated_brain: dynamic_system_prompt,
        model,
      });
      return { result: { dynamic_system_prompt } };
    },
  });

  return ctx.turns.jobs.waitForResult(job);
}

/** Edita um cérebro de NPC existente (assíncrono + persistido em `session_pending_work`). */
export async function editParticipantBrain(
  ctx: AppContext,
  log: FastifyBaseLogger,
  dialogue: DialogueSession,
  session: Session,
  rawNpcName: string,
  rawCurrentBrain: string,
  hint?: string,
  opts?: { participantId?: string },
): Promise<{ dynamic_system_prompt: string }> {
  const npcName = cleanSpeakerName(rawNpcName);
  if (!npcName) throw new HttpError(400, 'Informe o nome do personagem para editar o cérebro.');
  const currentBrain = rawCurrentBrain.trim();
  if (currentBrain.length === 0) throw new HttpError(400, 'O cérebro atual não pode estar vazio para edição com IA.');
  const gateway = ctx.gatewayProvider();
  const model = await ctx.models.resolve(session);
  const generateReq = buildNpcBrainEditRequest({
    model,
    dialogue,
    participants: ctx.repos.dialogues.listParticipants(dialogue.id),
    messages: ctx.repos.dialogues.listMessages(dialogue.id),
    npcName,
    currentBrain,
    hint,
  });

  const job = ctx.turns.jobs.start(session.id, 'dialogue_edit_brain', {
    retainOnComplete: true,
    meta: {
      dialogue_id: dialogue.id,
      npc_name: npcName,
      ...(opts?.participantId ? { participant_id: opts.participantId } : {}),
      brain_mode: 'edit',
    },
    formatError: (err) => {
      log.error({ err }, 'Falha ao editar o cérebro do NPC');
      return friendlyError(err).replace('narrativa', 'persona do NPC');
    },
    run: async (handle) => {
      handle.emit('start', { model, job_id: handle.id, kind: handle.kind });
      const dynamic_system_prompt = await streamBrainPrompt(
        gateway,
        { ...generateReq, signal: handle.signal },
        log,
        'Falha ao editar o cérebro do NPC',
        'persona do NPC',
      );
      ctx.repos.pendingWork.upsert(session.id, 'npc_brain', {
        dialogue_id: dialogue.id,
        mode: 'edit',
        ...(opts?.participantId ? { participant_id: opts.participantId } : {}),
        npc_name: npcName,
        ...(hint?.trim() ? { hint: hint.trim() } : {}),
        generated_brain: dynamic_system_prompt,
        model,
      });
      return { result: { dynamic_system_prompt } };
    },
  });

  return ctx.turns.jobs.waitForResult(job);
}

/** Encerra o diálogo ativo e o transforma em página narrada (ou substitui a página em "Refazer"). */
export async function concludeDialogue(
  ctx: AppContext,
  req: FastifyRequest,
  reply: FastifyReply,
  dialogue: DialogueSession,
  session: Session,
): Promise<void> {
  const { repos, turns } = ctx;
  const messages = repos.dialogues.listMessages(dialogue.id);
  if (messages.length === 0) {
    throw new HttpError(409, 'Nenhuma fala foi trocada. Cancele o diálogo em vez de encerrá-lo.');
  }
  if (turns.isBusy(`d:${dialogue.id}`)) {
    const multi = repos.dialogues.listParticipants(dialogue.id).length > 1;
    throw new HttpError(
      409,
      multi
        ? 'Aguarde a resposta dos personagens antes de encerrar o diálogo.'
        : 'Aguarde a resposta do NPC antes de encerrar o diálogo.',
    );
  }
  if (turns.isBusy(session.id)) {
    throw new HttpError(409, 'Há uma operação em andamento nesta sessão.');
  }

  const rawTranscript = formatDialoguePage(dialogue, messages);
  const redo = dialogue.redo_page_id ? repos.pages.get(dialogue.redo_page_id) : undefined;
  if (dialogue.redo_page_id && (!redo || redo.is_archived || redo.kind !== 'dialogue')) {
    throw new HttpError(409, 'A página que este diálogo substituiria já não está disponível. Descarte o diálogo.');
  }
  const active = repos.pages.listActive(session.id);
  const following = redo ? active.filter((p) => p.order_index > redo.order_index) : [];

  await turns.runDialoguePage(req, reply, {
    session,
    rawTranscript,
    kind: 'dialogue_conclude',
    meta: { ...(redo ? { replace_id: redo.id } : {}), dialogue_id: dialogue.id },
    // No refazer, o contexto é a história antes da página que será substituída.
    precedingPages: redo ? active.filter((p) => p.order_index < redo.order_index) : active,
    fallbackToRaw: true,
    persist: (text, model, narration) => {
      const raw = narration === 'fallback';
      const outcome = repos.transaction(() => {
        let page;
        let discarded = 0;
        if (redo) {
          discarded = repos.pages.deleteAfter(session.id, redo.order_index);
          repos.dialogues.deleteByPage(redo.id);
          page = repos.pages.replaceGeneration(redo.id, {
            player_instruction: rawTranscript,
            generated_text: text,
            model_identifier: model,
            raw_dialogue: raw,
            npc_name: dialogue.npc_name,
          })!;
          repos.audio.delete(redo.id); // o áudio narrava a conversa antiga
        } else {
          page = repos.pages.append(session.id, {
            player_instruction: rawTranscript,
            generated_text: text,
            model_identifier: model,
            kind: 'dialogue',
            npc_name: dialogue.npc_name,
            raw_dialogue: raw,
          });
        }
        repos.dialogues.conclude(dialogue.id, page.id);
        repos.sessions.touch(session.id);
        return { page, discarded, narration };
      });
      if (redo) {
        ctx.audio.cancelMany([redo.id, ...following.map((p) => p.id)]);
        repos.audio.reclaim();
      }
      return outcome;
    },
  });
}
