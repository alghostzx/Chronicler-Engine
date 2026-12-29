import type { FastifyReply, FastifyRequest } from 'fastify';
import { openSse, type SseStream } from './sse.js';

export type SessionEventReason =
  | 'catchup'
  | 'job_started'
  | 'job_completed'
  | 'job_error'
  | 'job_cancelled'
  | 'page_updated'
  | 'dialogue_updated'
  | 'archive_updated'
  | 'context_updated'
  | 'draft_updated'
  | 'pending_work_updated';

/**
 * Hub de eventos SSE por sessão: o servidor atua como máquina de estados e publica toda mutação
 * com um número de revisão monotônico (`rev`). Clientes conectados apenas espelham o servidor,
 * independentemente de a aba estar visível ou em segundo plano.
 */
export class SessionEventHub {
  private readonly revisions = new Map<string, number>();
  private readonly subscribers = new Map<string, Set<SseStream>>();
  private readonly cleanups = new Set<() => void>();

  currentRev(sessionId: string): number {
    return this.revisions.get(sessionId) ?? 0;
  }

  publish(sessionId: string, reason: SessionEventReason): number {
    const next = (this.revisions.get(sessionId) ?? 0) + 1;
    this.revisions.set(sessionId, next);
    const set = this.subscribers.get(sessionId);
    if (set) {
      for (const s of set) {
        s.send('sync', { rev: next, reason });
      }
    }
    return next;
  }

  async attachSse(
    sessionId: string,
    req: FastifyRequest,
    reply: FastifyReply,
    sinceRev?: number,
  ): Promise<void> {
    const sse = openSse(req, reply);
    const rev = this.currentRev(sessionId);
    sse.send('hello', { rev });
    if (sinceRev !== undefined && rev > sinceRev) {
      sse.send('sync', { rev, reason: 'catchup' });
    }

    let set = this.subscribers.get(sessionId);
    if (!set) {
      set = new Set();
      this.subscribers.set(sessionId, set);
    }
    set.add(sse);

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        sse.signal.removeEventListener('abort', finish);
        this.cleanups.delete(closeForShutdown);
        set!.delete(sse);
        if (set!.size === 0) this.subscribers.delete(sessionId);
        resolve();
      };
      const closeForShutdown = () => {
        sse.end();
        finish();
      };
      this.cleanups.add(closeForShutdown);
      if (sse.signal.aborted) {
        finish();
        return;
      }
      sse.signal.addEventListener('abort', finish, { once: true });
    });
  }

  closeAll(): void {
    for (const fn of [...this.cleanups]) fn();
    this.cleanups.clear();
    this.subscribers.clear();
  }
}
