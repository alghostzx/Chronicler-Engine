import type { FastifyReply, FastifyRequest } from 'fastify';
import { buildComposedNarratorRequest, type ArchiveSummaryRef, type NarratorRequestParts } from '../ai/contextBuilder.js';
import { NpcResponseError } from '../ai/dialogue.js';
import { GenerationError } from '../ai/gateway.js';
import { streamNarratorTurn } from '../ai/narrator.js';
import { NarratorResponseError, type NarratorResult } from '../ai/narratorSchema.js';
import { buildDialoguePageRequest, checkDialogueFidelity, MAX_NARRATION_ATTEMPTS } from '../ai/dialogueProse.js';
import { buildComposedPartInstruction, DecomposeResponseError } from '../ai/promptDecomposer.js';
import { HttpError, type AppContext } from '../context.js';
import type { DialogueSession, Page, Session } from '../db/types.js';
import { JobCancelledError, SessionJobManager, type JobEvent, type JobKind, type JobMeta } from './jobManager.js';
import { getNarratorThinkingLevel, isNarratorCacheEnabled } from './settings.js';

export interface PersistOutcome {
  page: Page;
  /** Páginas posteriores descartadas (apenas em regeneração intermediária). */
  discarded: number;
  dialogue?: DialogueSession;
  /** Diálogo narrado: `fallback` = o Narrador não manteve as falas e a página guarda a transcrição crua. */
  narration?: 'narrated' | 'fallback';
}

export function friendlyError(err: unknown): string {
  if (
    err instanceof GenerationError ||
    err instanceof NarratorResponseError ||
    err instanceof NpcResponseError ||
    err instanceof DecomposeResponseError
  ) {
    return err.message;
  }
  const message = err instanceof Error ? err.message : String(err);
  return `Falha ao gerar a narrativa: ${message.slice(0, 300)}`;
}

/**
 * Orquestra turnos do Narrador (próxima página, regeneração, costura de diálogo), jobs assíncronos
 * desacoplados da conexão HTTP (`SessionJobManager`) e as travas de concorrência compartilhadas.
 */
export class TurnRunner {
  /** Chaves síncronas em uso (ex.: `compact/confirm`, `d:<id do diálogo>`). */
  private readonly busy = new Set<string>();
  /** Gerenciador de jobs assíncronos por sessão (sobrevivem a F5 / queda de rede). */
  readonly jobs: SessionJobManager;

  constructor(private readonly ctx: AppContext) {
    this.jobs = new SessionJobManager(ctx.events);
  }

  isBusy(key: string): boolean {
    return this.busy.has(key) || this.jobs.isRunning(key);
  }

  /** Reserva a chave; falha com 409 se já estiver reservada ou houver job rodando. */
  claim(key: string, message = 'Já existe uma geração em andamento nesta sessão.'): void {
    if (this.isBusy(key)) throw new HttpError(409, message);
    this.busy.add(key);
  }

  release(key: string): void {
    this.busy.delete(key);
  }

  /** Executa uma ação assíncrona garantindo reserva e liberação infalível da chave. */
  async withClaim<T>(key: string, fn: () => Promise<T>, message?: string): Promise<T> {
    this.claim(key, message);
    try {
      return await fn();
    } finally {
      this.release(key);
    }
  }

  /** Cria o diálogo pedido pelo Narrador, se houver `dialogue_trigger` ativo e válido. */
  maybeCreateDialogue(sessionId: string, result: NarratorResult): DialogueSession | undefined {
    const t = result.dialogue_trigger;
    if (!t.activate) return undefined;
    return this.ctx.repos.dialogues.create(sessionId, t.npc_name!, t.dynamic_system_prompt!, {
      playerName: t.player_name,
      participants: t.participants,
    });
  }

  private assertSessionFree(sessionId: string): void {
    if (this.isBusy(sessionId)) {
      throw new HttpError(409, 'Já existe uma geração em andamento nesta sessão.');
    }
  }

  /**
   * Executa um turno do Narrador via SSE em um job desacoplado da conexão HTTP.
   * Desconexão do cliente (F5 / rede) não interrompe a geração; apenas `jobs.cancel(session.id)` aborta.
   */
  async run(
    req: FastifyRequest,
    reply: FastifyReply,
    opts: {
      session: Session;
      request: NarratorRequestParts;
      precedingPages?: Pick<Page, 'generated_text' | 'order_index'>[];
      kind?: Extract<JobKind, 'narrative_next' | 'narrative_regenerate'>;
      meta?: JobMeta;
      persist: (result: NarratorResult, model: string) => PersistOutcome;
    },
  ): Promise<void> {
    const { session } = opts;
    this.assertSessionFree(session.id);
    // Falhas antes de abrir o SSE (ex.: sem chave) ainda retornam JSON normal.
    const gateway = this.ctx.gatewayProvider();
    const model = await this.ctx.models.resolve(session);

    const job = this.jobs.start(session.id, opts.kind ?? 'narrative_next', {
      meta: opts.meta,
      formatError: (err) => {
        req.log.error({ err }, 'Falha na geração do turno narrativo');
        return friendlyError(err);
      },
      run: async (handle) => {
        handle.emit('start', { model, job_id: handle.id, kind: handle.kind });

        let result: NarratorResult | undefined;
        const disableCache = !isNarratorCacheEnabled((k) => this.ctx.repos.settings.get(k));
        const thinkingLevel = getNarratorThinkingLevel((k) => this.ctx.repos.settings.get(k));
        for await (const ev of streamNarratorTurn(gateway, {
          model,
          request: opts.request,
          signal: handle.signal,
          disableCache,
          thinkingLevel,
        })) {
          if (ev.type === 'chunk') handle.emit('chunk', { text: ev.text });
          else result = ev.result;
        }
        if (handle.signal.aborted) throw new JobCancelledError();
        if (!result) throw new NarratorResponseError('O Narrador não devolveu texto narrativo.');

        const trigger = result.dialogue_trigger;
        if (trigger.activate && trigger.npc_names && trigger.npc_names.length > 0) {
          const defaultPrompt = trigger.dynamic_system_prompt ?? '';
          trigger.participants = trigger.npc_names.map((npcName) => ({
            npc_name: npcName,
            dynamic_system_prompt: defaultPrompt,
          }));
          trigger.dynamic_system_prompt = defaultPrompt;
        }

        const outcome = opts.persist(result, model);
        this.ctx.audio.autoStart(session, outcome.page);

        const finalEvents: JobEvent[] = [
          { event: 'page', data: { page: this.ctx.audio.decorate([outcome.page])[0], discarded: outcome.discarded } },
        ];
        if (outcome.dialogue) {
          finalEvents.push({
            event: 'dialogue_trigger',
            data: { dialogue_id: outcome.dialogue.id, npc_name: outcome.dialogue.npc_name },
          });
        }
        return { finalEvents };
      },
    });

    await this.jobs.attachSse(session.id, req, reply, { job, replay: true });
  }

  /**
   * Executa uma geração composta (N sub-prompts em sequência que se consolidam em 1 única página) via SSE
   * em um job desacoplado da conexão HTTP.
   */
  async runComposed(
    req: FastifyRequest,
    reply: FastifyReply,
    opts: {
      session: Session;
      archives: ArchiveSummaryRef[];
      precedingPages: Pick<Page, 'generated_text' | 'order_index'>[];
      parts: string[];
      sharedContext?: string;
      /** Textos já gerados das partes 1..(K-1) preservadas numa regeneração em cascata. */
      preservedParts?: string[];
      /** Metadados opcionais para checkpoint incremental em `session_pending_work` (`kind = 'composed'`). */
      checkpoint?: {
        mode: 'next' | 'regenerate';
        targetPageId?: string;
        playerInstruction: string;
        partTitles: string[];
        laterCount?: number;
      };
      meta?: JobMeta;
      persist: (result: NarratorResult, model: string, generatedParts: string[]) => PersistOutcome;
    },
  ): Promise<void> {
    const { session, parts, checkpoint } = opts;
    this.assertSessionFree(session.id);
    const gateway = this.ctx.gatewayProvider();
    const model = await this.ctx.models.resolve(session);

    const buildCheckpointParts = () =>
      parts.map((prompt, idx) => ({
        title: (checkpoint?.partTitles[idx] ?? '').trim() || `Parte ${idx + 1}`,
        prompt,
      }));

    const saveCheckpoint = (
      generatedChunks: string[],
      lastTrigger: NarratorResult['dialogue_trigger'] | undefined,
      errorMessage?: string,
    ) => {
      if (!checkpoint) return;
      this.ctx.repos.pendingWork.upsert(session.id, 'composed', {
        mode: checkpoint.mode,
        ...(checkpoint.targetPageId ? { target_page_id: checkpoint.targetPageId } : {}),
        player_instruction: checkpoint.playerInstruction,
        shared_context: opts.sharedContext ?? '',
        parts: buildCheckpointParts(),
        generated_parts: [...generatedChunks],
        ...(lastTrigger ? { last_trigger: lastTrigger } : {}),
        model,
        ...(errorMessage ? { error_message: errorMessage } : {}),
        ...(checkpoint.laterCount && checkpoint.laterCount > 0 ? { later_count: checkpoint.laterCount } : {}),
      });
    };

    if (checkpoint) {
      // Ao iniciar a narração composta, o plano de decomposição vira checkpoint ativo.
      this.ctx.repos.pendingWork.delete(session.id, 'decompose');
    }

    const preserved = (opts.preservedParts ?? []).map((t) => t.trim());
    const generatedChunks: string[] = [...preserved];
    let lastTrigger: NarratorResult['dialogue_trigger'] = { activate: false };

    const job = this.jobs.start(session.id, 'narrative_composed', {
      meta: opts.meta,
      formatError: (err) => {
        req.log.error({ err }, 'Falha na geração da página composta');
        const msg = friendlyError(err);
        if (checkpoint) {
          if (generatedChunks.length > 0) {
            saveCheckpoint(generatedChunks, lastTrigger, msg);
          } else {
            this.ctx.repos.pendingWork.delete(session.id, 'composed');
          }
        }
        return msg;
      },
      run: async (handle) => {
        handle.emit('start', { model, job_id: handle.id, kind: handle.kind });

        const startIndex = preserved.length;
        if (checkpoint && generatedChunks.length > 0) {
          saveCheckpoint(generatedChunks, lastTrigger);
        }

        if (preserved.length > 0) {
          handle.emit('chunk', { text: preserved.join('\n\n') });
        }

        for (let i = startIndex; i < parts.length; i++) {
          if (handle.signal.aborted) {
            if (checkpoint && generatedChunks.length > 0) {
              saveCheckpoint(generatedChunks, lastTrigger, 'Geração cancelada pelo usuário.');
            }
            throw new JobCancelledError();
          }
          const partNumber = i + 1;
          handle.emit('status', {
            phase: 'composed_part',
            index: partNumber,
            total: parts.length,
            message: `Narrando parte ${partNumber} de ${parts.length}…`,
          });

          const partInstruction = buildComposedPartInstruction({
            partPrompt: parts[i]!,
            partIndex: partNumber,
            totalParts: parts.length,
          });

          const request = buildComposedNarratorRequest({
            session,
            archives: opts.archives,
            precedingPages: opts.precedingPages,
            sharedContext: opts.sharedContext,
            generatedParts: generatedChunks,
            partInstruction,
          });

          const thinkingLevel = getNarratorThinkingLevel((k) => this.ctx.repos.settings.get(k));
          let partResult: NarratorResult | undefined;
          let sentSeparator = false;
          for await (const ev of streamNarratorTurn(gateway, {
            model,
            request,
            signal: handle.signal,
            disableCache: false,
            thinkingLevel,
          })) {
            if (ev.type === 'chunk') {
              if (i > 0 && !sentSeparator) {
                sentSeparator = true;
                handle.emit('chunk', { text: '\n\n' });
              }
              handle.emit('chunk', { text: ev.text });
            } else {
              partResult = ev.result;
            }
          }
          if (handle.signal.aborted) {
            if (checkpoint && generatedChunks.length > 0) {
              saveCheckpoint(generatedChunks, lastTrigger, 'Geração cancelada pelo usuário.');
            }
            throw new JobCancelledError();
          }
          if (!partResult) throw new NarratorResponseError(`O Narrador não devolveu texto para a parte ${partNumber}.`);

          generatedChunks.push(partResult.narrative_text.trim());
          if (partNumber === parts.length) {
            lastTrigger = partResult.dialogue_trigger;
          }
          // Salva checkpoint incremental imediatamente após cada parte concluída para nunca perder chamadas pagas.
          saveCheckpoint(generatedChunks, lastTrigger);
        }

        const combinedText = generatedChunks.filter((t) => t.length > 0).join('\n\n');
        const finalResult: NarratorResult = {
          narrative_text: combinedText,
          dialogue_trigger: lastTrigger,
        };

        const trigger = finalResult.dialogue_trigger;
        if (trigger.activate && trigger.npc_names && trigger.npc_names.length > 0) {
          const defaultPrompt = trigger.dynamic_system_prompt ?? '';
          trigger.participants = trigger.npc_names.map((npcName) => ({
            npc_name: npcName,
            dynamic_system_prompt: defaultPrompt,
          }));
          trigger.dynamic_system_prompt = defaultPrompt;
        }

        const outcome = opts.persist(finalResult, model, generatedChunks);
        this.ctx.audio.autoStart(session, outcome.page);

        const finalEvents: JobEvent[] = [
          { event: 'page', data: { page: this.ctx.audio.decorate([outcome.page])[0], discarded: outcome.discarded } },
        ];
        if (outcome.dialogue) {
          finalEvents.push({
            event: 'dialogue_trigger',
            data: { dialogue_id: outcome.dialogue.id, npc_name: outcome.dialogue.npc_name },
          });
        }
        return { finalEvents };
      },
    });

    await this.jobs.attachSse(session.id, req, reply, { job, replay: true });
  }

  /**
   * Narra um diálogo (encerrar um diálogo ou "Narrar diálogo" numa página crua) via SSE em um job
   * desacoplado da conexão HTTP.
   */
  async runDialoguePage(
    req: FastifyRequest,
    reply: FastifyReply,
    opts: {
      session: Session;
      /** Transcrição crua (`**Nome:** fala`): fonte das falas e verificação. */
      rawTranscript: string;
      precedingPages: Page[];
      fallbackToRaw: boolean;
      kind?: Extract<JobKind, 'dialogue_conclude' | 'dialogue_narrate'>;
      meta?: JobMeta;
      /** `text` é a prosa aprovada ou, no fallback, a transcrição crua; `model` é null no fallback. */
      persist: (text: string, model: string | null, narration: 'narrated' | 'fallback') => PersistOutcome;
    },
  ): Promise<void> {
    const { session } = opts;
    this.assertSessionFree(session.id);
    const gateway = this.ctx.gatewayProvider();
    const model = await this.ctx.models.resolve(session);

    const job = this.jobs.start(session.id, opts.kind ?? 'dialogue_conclude', {
      meta: opts.meta,
      formatError: (err) => {
        req.log.error({ err }, 'Falha ao narrar o diálogo');
        return friendlyError(err);
      },
      run: async (handle) => {
        handle.emit('start', { model, job_id: handle.id, kind: handle.kind });

        let approved: string | undefined;
        let missing: string[] = [];
        let missingLines: string[] = [];
        for (let attempt = 1; attempt <= MAX_NARRATION_ATTEMPTS && !approved; attempt++) {
          if (handle.signal.aborted) throw new JobCancelledError();
          if (attempt > 1) handle.emit('retry', { attempt, of: MAX_NARRATION_ATTEMPTS });
          handle.emit('status', {
            phase: 'narrating_dialogue',
            attempt,
            total: MAX_NARRATION_ATTEMPTS,
            message:
              attempt === 1
                ? 'Transformando as falas do diálogo em prosa literária…'
                : `Reescrevendo a página para preservar as falas (tentativa ${attempt} de ${MAX_NARRATION_ATTEMPTS})…`,
          });
          const request = buildDialoguePageRequest({
            session,
            archives: this.ctx.repos.archives.list(session.id),
            precedingPages: opts.precedingPages,
            rawTranscript: opts.rawTranscript,
            previousMissing: missing,
            previousMissingLines: missingLines,
          });
          const thinkingLevel = getNarratorThinkingLevel((k) => this.ctx.repos.settings.get(k));
          let result: NarratorResult | undefined;
          try {
            for await (const ev of streamNarratorTurn(gateway, {
              model,
              request,
              signal: handle.signal,
              thinkingLevel,
            })) {
              if (ev.type === 'chunk') handle.emit('chunk', { text: ev.text });
              else result = ev.result;
            }
          } catch (err) {
            if (handle.signal.aborted || err instanceof JobCancelledError) throw new JobCancelledError();
            if (!(err instanceof NarratorResponseError)) throw err;
            missing = [];
            missingLines = [];
            continue;
          }
          if (handle.signal.aborted) throw new JobCancelledError();
          if (!result) continue;
          const check = checkDialogueFidelity(opts.rawTranscript, result.narrative_text);
          if (check.ok) approved = result.narrative_text;
          else {
            missing = check.missing;
            missingLines = check.missingLines;
          }
        }

        if (!approved && !opts.fallbackToRaw) {
          throw new GenerationError(
            `O Narrador não conseguiu manter as falas intactas em ${MAX_NARRATION_ATTEMPTS} tentativas. A página continua como estava; tente de novo.`,
          );
        }
        const narration = approved ? 'narrated' : 'fallback';
        const outcome = opts.persist(approved ?? opts.rawTranscript, approved ? model : null, narration);
        this.ctx.audio.autoStart(session, outcome.page);

        return {
          finalEvents: [
            {
              event: 'page',
              data: {
                page: this.ctx.audio.decorate([outcome.page])[0],
                discarded: outcome.discarded,
                narration,
              },
            },
          ],
        };
      },
    });

    await this.jobs.attachSse(session.id, req, reply, { job, replay: true });
  }
}
