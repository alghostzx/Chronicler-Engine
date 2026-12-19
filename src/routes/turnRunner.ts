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
import { openSse } from './sse.js';
import { isNarratorCacheEnabled } from './settings.js';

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
 * Orquestra turnos do Narrador (próxima página, regeneração, costura de diálogo) e as
 * travas de concorrência compartilhadas entre as rotas.
 */
export class TurnRunner {
  /** Chaves em uso (id de sessão ou `d:<id do diálogo>`): evita turnos concorrentes. */
  private readonly busy = new Set<string>();

  constructor(private readonly ctx: AppContext) {}

  isBusy(key: string): boolean {
    return this.busy.has(key);
  }

  /** Reserva a chave; falha com 409 se já estiver reservada. */
  claim(key: string, message = 'Já existe uma geração em andamento nesta sessão.'): void {
    if (this.busy.has(key)) throw new HttpError(409, message);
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

  /**
   * Executa um turno do Narrador via SSE (deve ser chamado dentro de `withClaim(session.id, ...)`).
   * Eventos:
   *  - `start`  {model}
   *  - `chunk`  {text}              (parse incremental de narrative_text)
   *  - `status` {phase, message, ...} (progresso da geração dos cérebros de NPC quando há dialogue_trigger)
   *  - `page`  {page, discarded}  (no fechamento do payload, após persistir)
   *  - `dialogue_trigger` {dialogue_id, npc_name}   (somente se o Narrador ativou diálogo)
   *  - `error`  {message}
   *  - `done`   {}
   * Nada é gravado se a geração falhar ou o cliente desconectar.
   */
  async run(
    req: FastifyRequest,
    reply: FastifyReply,
    opts: {
      session: Session;
      request: NarratorRequestParts;
      precedingPages?: Pick<Page, 'generated_text' | 'order_index'>[];
      persist: (result: NarratorResult, model: string) => PersistOutcome;
    },
  ): Promise<void> {
    const { session } = opts;
    // Falhas antes de abrir o SSE (ex.: sem chave) ainda retornam JSON normal; a liberação da
    // reserva fica a cargo do `withClaim` externo.
    const gateway = this.ctx.gatewayProvider();
    const model = await this.ctx.models.resolve(session);

    const sse = openSse(req, reply);
    try {
      sse.send('start', { model });

      let result: NarratorResult | undefined;
      const disableCache = !isNarratorCacheEnabled((k) => this.ctx.repos.settings.get(k));
      for await (const ev of streamNarratorTurn(gateway, { model, request: opts.request, signal: sse.signal, disableCache })) {
        if (ev.type === 'chunk') sse.send('chunk', { text: ev.text });
        else result = ev.result;
      }
      if (sse.signal.aborted || !result) return;

      // Se o Narrador sinalizou que haverá um diálogo, registra os participantes com cérebro vazio
      // para que o autor possa definir opcionalmente a Direção Autoral antes de gerar os cérebros.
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
      // Geração automática de voz (se ligada) em segundo plano: não segura o turno nem o SSE.
      this.ctx.audio.autoStart(session, outcome.page);
      sse.send('page', { page: this.ctx.audio.decorate([outcome.page])[0], discarded: outcome.discarded });
      if (outcome.dialogue) {
        sse.send('dialogue_trigger', {
          dialogue_id: outcome.dialogue.id,
          npc_name: outcome.dialogue.npc_name,
        });
      }
      sse.send('done', {});
    } catch (err) {
      if (!sse.signal.aborted) {
        req.log.error({ err }, 'Falha na geração do turno narrativo');
        sse.send('error', { message: friendlyError(err) });
      }
    } finally {
      sse.end();
    }
  }

  /**
   * Executa uma geração composta (N sub-prompts em sequência que se consolidam em 1 única página) via SSE.
   * Ativa o prompt cache automaticamente durante o lote (`disableCache: false`) para que as partes 2..N
   * aproveitem o desconto de leitura (0.05x) do Gemini 4. Quando `preservedParts` é informado (regeneração
   * em cascata a partir da Parte K), preserva as partes `1..(K-1)` e gera apenas `K..N`. Atômico: qualquer
   * falha descarta tudo sem gravar.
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
      persist: (result: NarratorResult, model: string, generatedParts: string[]) => PersistOutcome;
    },
  ): Promise<void> {
    const { session, parts } = opts;
    const gateway = this.ctx.gatewayProvider();
    const model = await this.ctx.models.resolve(session);

    const sse = openSse(req, reply);
    try {
      sse.send('start', { model });

      const preserved = (opts.preservedParts ?? []).map((t) => t.trim());
      const startIndex = preserved.length;
      const generatedChunks: string[] = [...preserved];
      let lastTrigger: NarratorResult['dialogue_trigger'] = { activate: false };

      if (preserved.length > 0) {
        sse.send('chunk', { text: preserved.join('\n\n') });
      }

      for (let i = startIndex; i < parts.length; i++) {
        const partNumber = i + 1;
        sse.send('status', {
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

        let partResult: NarratorResult | undefined;
        let sentSeparator = false;
        // Cache ligado durante o lote: Parte 1 grava o prefixo (1.25x) e Partes 2..N leem a 0.05x.
        for await (const ev of streamNarratorTurn(gateway, {
          model,
          request,
          signal: sse.signal,
          disableCache: false,
        })) {
          if (ev.type === 'chunk') {
            if (i > 0 && !sentSeparator) {
              sentSeparator = true;
              sse.send('chunk', { text: '\n\n' });
            }
            sse.send('chunk', { text: ev.text });
          } else {
            partResult = ev.result;
          }
        }
        if (sse.signal.aborted || !partResult) return;

        generatedChunks.push(partResult.narrative_text.trim());
        if (partNumber === parts.length) {
          lastTrigger = partResult.dialogue_trigger;
        }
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
      sse.send('page', { page: this.ctx.audio.decorate([outcome.page])[0], discarded: outcome.discarded });
      if (outcome.dialogue) {
        sse.send('dialogue_trigger', {
          dialogue_id: outcome.dialogue.id,
          npc_name: outcome.dialogue.npc_name,
        });
      }
      sse.send('done', {});
    } catch (err) {
      if (!sse.signal.aborted) {
        req.log.error({ err }, 'Falha na geração da página composta');
        sse.send('error', { message: friendlyError(err) });
      }
    } finally {
      sse.end();
    }
  }

  /**
   * Narra um diálogo (encerrar um diálogo ou "Narrar diálogo" numa página crua) via SSE (deve ser chamado
   * dentro de `withClaim(session.id, ...)`). O Narrador escreve a prosa em volta das falas, que precisam
   * voltar literais (`checkDialogueFidelity`); reprovado, tenta de novo até `MAX_NARRATION_ATTEMPTS` vezes
   * (evento `retry`, o cliente esvazia o texto em tela). Esgotadas as tentativas: com `fallbackToRaw` grava
   * a transcrição crua (`narration: 'fallback'`); sem ele, avisa por `error` e nada muda. Erros da API também
   * não gravam nada.
   * Eventos: `start`, `chunk`, `retry` {attempt, of}, `page` {page, discarded, narration}, `error`, `done`.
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
      /** `text` é a prosa aprovada ou, no fallback, a transcrição crua; `model` é null no fallback. */
      persist: (text: string, model: string | null, narration: 'narrated' | 'fallback') => PersistOutcome;
    },
  ): Promise<void> {
    const { session } = opts;
    const gateway = this.ctx.gatewayProvider();
    const model = await this.ctx.models.resolve(session);

    const sse = openSse(req, reply);
    try {
      sse.send('start', { model });

      let approved: string | undefined;
      let missing: string[] = [];
      let missingLines: string[] = [];
      for (let attempt = 1; attempt <= MAX_NARRATION_ATTEMPTS && !approved; attempt++) {
        if (attempt > 1) sse.send('retry', { attempt, of: MAX_NARRATION_ATTEMPTS });
        sse.send('status', {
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
        let result: NarratorResult | undefined;
        try {
          for await (const ev of streamNarratorTurn(gateway, { model, request, signal: sse.signal })) {
            if (ev.type === 'chunk') sse.send('chunk', { text: ev.text });
            else result = ev.result;
          }
        } catch (err) {
          if (!(err instanceof NarratorResponseError)) throw err;
          missing = []; // JSON inválido conta como tentativa perdida
          missingLines = [];
          continue;
        }
        if (sse.signal.aborted) return;
        if (!result) continue;
        const check = checkDialogueFidelity(opts.rawTranscript, result.narrative_text);
        if (check.ok) approved = result.narrative_text;
        else {
          missing = check.missing;
          missingLines = check.missingLines;
        }
      }

      if (!approved && !opts.fallbackToRaw) {
        sse.send('error', {
          message: `O Narrador não conseguiu manter as falas intactas em ${MAX_NARRATION_ATTEMPTS} tentativas. A página continua como estava; tente de novo.`,
        });
        return;
      }
      const narration = approved ? 'narrated' : 'fallback';
      const outcome = opts.persist(approved ?? opts.rawTranscript, approved ? model : null, narration);
      this.ctx.audio.autoStart(session, outcome.page);
      sse.send('page', { page: this.ctx.audio.decorate([outcome.page])[0], discarded: outcome.discarded, narration });
      sse.send('done', {});
    } catch (err) {
      if (!sse.signal.aborted) {
        req.log.error({ err }, 'Falha ao narrar o diálogo');
        sse.send('error', { message: friendlyError(err) });
      }
    } finally {
      sse.end();
    }
  }
}
