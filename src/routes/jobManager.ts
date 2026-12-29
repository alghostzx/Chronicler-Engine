import type { FastifyReply, FastifyRequest } from 'fastify';
import { HttpError } from '../context.js';
import { uuidv7 } from '../db/uuidv7.js';
import type { SessionEventHub } from './sessionEvents.js';
import { openSse, type SseStream } from './sse.js';

export type JobKind =
  | 'narrative_next'
  | 'narrative_regenerate'
  | 'narrative_composed'
  | 'dialogue_conclude'
  | 'dialogue_narrate'
  | 'dialogue_message'
  | 'dialogue_prepare_brains'
  | 'dialogue_generate_brain'
  | 'dialogue_edit_brain'
  | 'decompose'
  | 'compaction_preview'
  | 'compaction_refine';

export type JobStatus = 'running' | 'completed' | 'error' | 'cancelled';

export interface JobEvent {
  event: string;
  data: unknown;
}

export interface JobMeta {
  replace_id?: string;
  keep_later?: boolean;
  dialogue_id?: string;
  player_instruction?: string;
  before_page_id?: string;
  later_count?: number;
  target_parts?: number;
  guidance?: string;
  covered_page_end_index?: number;
  npc_name?: string;
  participant_id?: string;
  brain_mode?: 'create' | 'edit';
}

export interface PublicJobSnapshot {
  id: string;
  kind: JobKind;
  status: JobStatus;
  model: string | null;
  text: string;
  status_event: Record<string, unknown> | null;
  meta: JobMeta;
  result?: unknown;
  error?: string;
  created_at: number;
}

export class JobCancelledError extends Error {
  constructor() {
    super('Geração cancelada pelo usuário.');
    this.name = 'JobCancelledError';
  }
}

/** Tempo máximo que um resultado de modal ou erro não visto fica retido em memória (30 min). */
const RETAIN_TTL_MS = 30 * 60 * 1000;

export interface RunningJobHandle {
  readonly id: string;
  readonly sessionId: string;
  readonly kind: JobKind;
  readonly signal: AbortSignal;
  emit(event: string, data: unknown): void;
  setResult(result: unknown): void;
}

class SessionJob {
  readonly id = uuidv7();
  readonly createdAt = Date.now();
  readonly abortController = new AbortController();
  readonly subscribers = new Set<SseStream>();
  status: JobStatus = 'running';
  model: string | null = null;
  text = '';
  statusEvent: Record<string, unknown> | null = null;
  result: unknown = undefined;
  error: string | undefined = undefined;
  finalEvents: JobEvent[] = [];
  doneData: Record<string, unknown> = {};
  errorExtra: Record<string, unknown> | undefined = undefined;
  retainTimer: NodeJS.Timeout | undefined;
  donePromise!: Promise<void>;
  /** Erro original (para rotas JSON que dão `await job.waitForResult()`). */
  rejectionError: unknown = undefined;

  constructor(
    readonly sessionId: string,
    readonly kind: JobKind,
    readonly meta: JobMeta,
    readonly retainOnComplete: boolean,
  ) {}

  emit(event: string, data: unknown): void {
    if (this.status !== 'running') return;
    if (event === 'start' && data && typeof data === 'object' && 'model' in data) {
      const m = (data as { model?: unknown }).model;
      if (typeof m === 'string') this.model = m;
    } else if (event === 'chunk' && data && typeof data === 'object' && 'text' in data) {
      const t = (data as { text?: unknown }).text;
      if (typeof t === 'string') this.text += t;
    } else if (event === 'retry') {
      this.text = '';
    } else if (event === 'status' && data && typeof data === 'object') {
      this.statusEvent = data as Record<string, unknown>;
    }
    for (const s of this.subscribers) {
      s.send(event, data);
    }
  }

  snapshot(): PublicJobSnapshot {
    return {
      id: this.id,
      kind: this.kind,
      status: this.status,
      model: this.model,
      text: this.text,
      status_event: this.statusEvent,
      meta: this.meta,
      ...(this.status === 'completed' && this.retainOnComplete ? { result: this.result } : {}),
      ...(this.status === 'error' && this.error ? { error: this.error } : {}),
      created_at: this.createdAt,
    };
  }

  clearTimer(): void {
    if (this.retainTimer) {
      clearTimeout(this.retainTimer);
      this.retainTimer = undefined;
    }
  }
}

/**
 * Gerencia jobs assíncronos por sessão em memória, desacoplados da conexão HTTP:
 * - Um F5, troca de aba ou queda de rede apenas desconecta o ouvinte SSE; o job continua no servidor.
 * - Múltiplas abas/dispositivos podem se inscrever no mesmo job simultaneamente.
 * - Cancelamento só ocorre via `cancel(sessionId)` explícito.
 */
export class SessionJobManager {
  private readonly jobs = new Map<string, SessionJob>();

  constructor(private readonly events?: SessionEventHub) {}

  /** Retorna o snapshot público do job ativo ou retido da sessão, se houver. */
  getSnapshot(sessionId: string): PublicJobSnapshot | null {
    const job = this.jobs.get(sessionId);
    return job ? job.snapshot() : null;
  }

  /** Indica se há um job efetivamente em execução (`running`) nesta sessão. */
  isRunning(sessionId: string): boolean {
    return this.jobs.get(sessionId)?.status === 'running';
  }

  /**
   * Inicia um job em segundo plano para `sessionId`.
   * Falha com 409 se já houver um job `running` nessa sessão.
   */
  start<T = void>(
    sessionId: string,
    kind: JobKind,
    opts: {
      meta?: JobMeta;
      retainOnComplete?: boolean;
      busyMessage?: string;
      /**
       * Executa o trabalho assíncrono. Pode emitir eventos SSE via `handle.emit(...)` e
       * retornar `{ finalEvents?, result? }` ao concluir com sucesso.
       */
      run: (
        handle: RunningJobHandle,
      ) => Promise<{ finalEvents?: JobEvent[]; doneData?: Record<string, unknown>; result?: T } | void>;
      /** Formata erros não-cancelamento em mensagem amigável para o cliente. */
      formatError?: (err: unknown) => string;
      /** Metadados opcionais incluídos no evento SSE `error` (ex.: `pending_participant_id`). */
      errorMeta?: () => Record<string, unknown> | undefined;
    },
  ): SessionJob {
    const existing = this.jobs.get(sessionId);
    if (existing?.status === 'running') {
      throw new HttpError(409, opts.busyMessage ?? 'Já existe uma geração em andamento nesta sessão.');
    }
    existing?.clearTimer();

    const job = new SessionJob(sessionId, kind, opts.meta ?? {}, opts.retainOnComplete === true);
    this.jobs.set(sessionId, job);
    this.events?.publish(sessionId, 'job_started');

    const handle: RunningJobHandle = {
      id: job.id,
      sessionId,
      kind,
      signal: job.abortController.signal,
      emit: (event, data) => job.emit(event, data),
      setResult: (result) => {
        job.result = result;
      },
    };

    const scheduleCleanup = () => {
      job.clearTimer();
      job.retainTimer = setTimeout(() => {
        if (this.jobs.get(sessionId) === job) this.jobs.delete(sessionId);
      }, RETAIN_TTL_MS);
      job.retainTimer.unref?.();
    };

    job.donePromise = Promise.resolve().then(async () => {
      try {
        const outcome = await opts.run(handle);
        if (job.status === 'cancelled' || job.abortController.signal.aborted) {
          this.finalizeCancelled(job);
          return;
        }
        job.status = 'completed';
        if (outcome && 'result' in outcome && outcome.result !== undefined) {
          job.result = outcome.result;
        }
        const finalEvents = outcome?.finalEvents ?? [];
        const doneData = outcome?.doneData ?? {};
        job.finalEvents = finalEvents;
        job.doneData = doneData;

        for (const s of job.subscribers) {
          for (const ev of finalEvents) s.send(ev.event, ev.data);
          if (job.retainOnComplete && job.result !== undefined) {
            s.send('result', job.result);
          }
          s.send('done', doneData);
          s.end();
        }
        job.subscribers.clear();

        if (job.retainOnComplete) {
          scheduleCleanup();
        } else if (this.jobs.get(sessionId) === job) {
          this.jobs.delete(sessionId);
        }
        this.events?.publish(sessionId, 'job_completed');
      } catch (err) {
        if (job.status === 'cancelled' || job.abortController.signal.aborted || err instanceof JobCancelledError) {
          this.finalizeCancelled(job);
          return;
        }
        const message = opts.formatError ? opts.formatError(err) : (err instanceof Error ? err.message : String(err));
        const extra = opts.errorMeta?.();
        job.status = 'error';
        job.error = message;
        job.errorExtra = extra;
        job.rejectionError = err;

        const hadSubscribers = job.subscribers.size > 0;
        for (const s of job.subscribers) {
          s.send('error', { message, ...(extra ?? {}) });
          s.end();
        }
        job.subscribers.clear();

        if (hadSubscribers) {
          // O cliente conectado já recebeu o erro ao vivo: não retém para não duplicar no próximo F5.
          if (this.jobs.get(sessionId) === job) this.jobs.delete(sessionId);
        } else {
          // Nenhum cliente conectado (usuário saiu/deu F5): retém para avisar quando voltar.
          scheduleCleanup();
        }
        this.events?.publish(sessionId, 'job_error');
      }
    });

    return job;
  }

  /**
   * Anexa uma resposta HTTP como ouvinte SSE do job atual da sessão.
   * Quando `replay` é `true` (reconexão após F5), reenvia imediatamente o estado acumulado (`start`, `chunk`, `status`).
   * A desconexão do cliente apenas remove o ouvinte — nunca aborta o job.
   */
  async attachSse(
    sessionId: string,
    req: FastifyRequest,
    reply: FastifyReply,
    opts?: { replay?: boolean; job?: SessionJob },
  ): Promise<boolean> {
    const job = opts?.job ?? this.jobs.get(sessionId);
    if (!job) return false;

    const sse = openSse(req, reply);

    if (job.status !== 'running') {
      if (job.status === 'completed') {
        for (const ev of job.finalEvents) sse.send(ev.event, ev.data);
        if (job.retainOnComplete && job.result !== undefined) {
          sse.send('result', job.result);
        }
        sse.send('done', job.doneData);
      } else if (job.status === 'error') {
        sse.send('error', { message: job.error ?? 'Falha na geração.', ...(job.errorExtra ?? {}) });
      } else if (job.status === 'cancelled') {
        sse.send('cancelled', { job_id: job.id });
        sse.send('done', {});
      }
      sse.end();
      return true;
    }

    if (opts?.replay) {
      if (job.model) sse.send('start', { model: job.model, job_id: job.id, kind: job.kind });
      if (job.text) sse.send('chunk', { text: job.text });
      if (job.statusEvent) sse.send('status', job.statusEvent);
    }

    job.subscribers.add(sse);

    await new Promise<void>((resolve) => {
      const onDisconnect = () => {
        job.subscribers.delete(sse);
        resolve();
      };
      if (sse.signal.aborted) {
        onDisconnect();
        return;
      }
      sse.signal.addEventListener('abort', onDisconnect, { once: true });
      void job.donePromise.finally(() => {
        sse.signal.removeEventListener('abort', onDisconnect);
        job.subscribers.delete(sse);
        resolve();
      });
    });

    return true;
  }

  /**
   * Aguarda a conclusão de um job de resposta JSON (ex.: `/decompose`, `/compact/preview`, `/prepare-brains`).
   * Se o cliente desconectar no meio, o job continua normalmente em segundo plano.
   */
  async waitForResult<T>(job: SessionJob): Promise<T> {
    await job.donePromise;
    if (job.status === 'cancelled') {
      throw new HttpError(499, 'Geração cancelada pelo usuário.');
    }
    if (job.status === 'error') {
      if (job.rejectionError instanceof HttpError) throw job.rejectionError;
      throw new HttpError(502, job.error ?? 'Falha na operação.');
    }
    return job.result as T;
  }

  /** Cancela explicitamente o job `running` da sessão (1 clique). Retorna `true` se havia um job ativo. */
  cancel(sessionId: string): boolean {
    const job = this.jobs.get(sessionId);
    if (!job || job.status !== 'running') return false;
    job.status = 'cancelled';
    job.abortController.abort(new JobCancelledError());
    this.finalizeCancelled(job);
    return true;
  }

  /** Dispensa um job finalizado (`completed` / `error` / `cancelled`) retido em memória. */
  dismiss(sessionId: string): boolean {
    const job = this.jobs.get(sessionId);
    if (!job || job.status === 'running') return false;
    job.clearTimer();
    this.jobs.delete(sessionId);
    return true;
  }

  private finalizeCancelled(job: SessionJob): void {
    job.status = 'cancelled';
    for (const s of job.subscribers) {
      s.send('cancelled', { job_id: job.id });
      s.send('done', {});
      s.end();
    }
    job.subscribers.clear();
    job.clearTimer();
    if (this.jobs.get(job.sessionId) === job) {
      this.jobs.delete(job.sessionId);
    }
    this.events?.publish(job.sessionId, 'job_cancelled');
  }
}
