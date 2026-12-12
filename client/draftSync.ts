/**
 * Autosave do rascunho de prompt de página nova (por crônica).
 *
 * Estratégia:
 * - Fonte da verdade: servidor (`sessions.draft_prompt`, via `PUT /api/sessions/:id/draft`).
 * - Debounce curto (~500 ms) para não bombardear o servidor a cada tecla.
 * - Fallback local imediato (`localStorage`): gravado enquanto há edição pendente ainda não
 *   confirmada pelo servidor e removido assim que a versão mais recente é confirmada (`200 OK`).
 *   Isso garante zero perda ao fechar a aba/ficar offline sem nunca sobrescrever edições mais
 *   recentes vindas de outro aparelho.
 * - Flush com `keepalive: true` em `pagehide` e ao desmontar a tela (`dispose()`).
 */

export type DraftStatus = 'idle' | 'saving' | 'saved' | 'error';

export interface DraftSyncOptions {
  sessionId: string;
  /** Valor inicial vindo do servidor (`session.draft_prompt`). */
  serverDraft: string;
  /** Intervalo de debounce em ms (padrão: 500). */
  debounceMs?: number;
  /** Callback chamado sempre que o status visual mudar. */
  onStatusChange?: (status: DraftStatus) => void;
  /** Função de envio injetável (para testes). Padrão: `fetch` para `/api/sessions/:id/draft`. */
  saveFn?: (text: string, opts: { keepalive: boolean }) => Promise<void>;
}

const KEY_PREFIX = 'chronicler:draft:';
const MAX_DRAFT_LEN = 20_000;

export function draftStorageKey(sessionId: string): string {
  return `${KEY_PREFIX}${sessionId}`;
}

function readPendingLocal(sessionId: string): string | null {
  try {
    return localStorage.getItem(draftStorageKey(sessionId));
  } catch {
    return null;
  }
}

function writePendingLocal(sessionId: string, text: string): void {
  try {
    localStorage.setItem(draftStorageKey(sessionId), text);
  } catch {
    // Modo privado / cota cheia: segue apenas com sincronização no servidor.
  }
}

export function clearLocalDraft(sessionId: string): void {
  try {
    localStorage.removeItem(draftStorageKey(sessionId));
  } catch {
    // Sem acesso ao storage.
  }
}

async function defaultSave(sessionId: string, text: string, keepalive: boolean): Promise<void> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/draft`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draft_prompt: text }),
    keepalive,
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
}

export interface DraftSyncController {
  /** Valor atual do rascunho (já resolvido entre servidor e eventual pendência local). */
  readonly value: string;
  /** Status atual de sincronização. */
  readonly status: DraftStatus;
  /** Chamado a cada evento `input` na textarea do prompt de página nova. */
  onChange(text: string): void;
  /**
   * Chamado quando uma nova página é gerada com sucesso: o servidor já zerou `draft_prompt`
   * na mesma transação, então limpamos estado local, timers e indicador sem disparar outro PUT.
   */
  clearConfirmed(): void;
  /** Envia imediatamente qualquer edição pendente (ex.: `pagehide` ou antes de sair da tela). */
  flush(keepalive?: boolean): Promise<void>;
  /** Limpa listeners/timers e faz flush com `keepalive: true` se houver pendência. */
  dispose(): void;
}

export function createDraftSync(opts: DraftSyncOptions): DraftSyncController {
  const debounceMs = opts.debounceMs ?? 500;
  const saveFn = opts.saveFn ?? ((text, { keepalive }) => defaultSave(opts.sessionId, text, keepalive));

  const pendingLocal = readPendingLocal(opts.sessionId);
  let currentValue = pendingLocal !== null ? pendingLocal : opts.serverDraft;
  let lastSyncedValue = opts.serverDraft;
  let status: DraftStatus = currentValue.trim() === '' ? 'idle' : 'saved';
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const setStatus = (next: DraftStatus): void => {
    if (status === next) return;
    status = next;
    if (!disposed) opts.onStatusChange?.(next);
  };

  const cancelTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const sendNow = async (keepalive: boolean): Promise<void> => {
    cancelTimer();
    const toSend = currentValue.slice(0, MAX_DRAFT_LEN);
    if (toSend === lastSyncedValue) {
      clearLocalDraft(opts.sessionId);
      setStatus(toSend.trim() === '' ? 'idle' : 'saved');
      return;
    }
    const mySeq = ++seq;
    setStatus('saving');
    try {
      await saveFn(toSend, { keepalive });
      if (mySeq !== seq) return; // Houve edição mais recente enquanto o PUT estava em voo.
      lastSyncedValue = toSend;
      clearLocalDraft(opts.sessionId);
      setStatus(toSend.trim() === '' ? 'idle' : 'saved');
    } catch {
      if (mySeq !== seq) return;
      // Mantém a pendência no localStorage para não perder o texto.
      writePendingLocal(opts.sessionId, currentValue);
      setStatus('error');
    }
  };

  // Se restauramos uma pendência local diferente do servidor (ex.: aba fechou offline), sincroniza já.
  if (pendingLocal !== null) {
    if (pendingLocal === opts.serverDraft) {
      clearLocalDraft(opts.sessionId);
    } else {
      void sendNow(false);
    }
  }

  const onPageHide = (): void => {
    if (currentValue !== lastSyncedValue) {
      writePendingLocal(opts.sessionId, currentValue);
      void sendNow(true);
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', onPageHide);
  }

  return {
    get value(): string {
      return currentValue;
    },
    get status(): DraftStatus {
      return status;
    },
    onChange(text: string): void {
      currentValue = text;
      seq++;
      if (text === lastSyncedValue) {
        cancelTimer();
        clearLocalDraft(opts.sessionId);
        setStatus(text.trim() === '' ? 'idle' : 'saved');
        return;
      }
      writePendingLocal(opts.sessionId, text);
      setStatus('saving');
      cancelTimer();
      timer = setTimeout(() => {
        timer = null;
        void sendNow(false);
      }, debounceMs);
    },
    clearConfirmed(): void {
      cancelTimer();
      seq++;
      currentValue = '';
      lastSyncedValue = '';
      clearLocalDraft(opts.sessionId);
      setStatus('idle');
    },
    async flush(keepalive = false): Promise<void> {
      if (currentValue !== lastSyncedValue) {
        await sendNow(keepalive);
      } else {
        cancelTimer();
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      cancelTimer();
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide);
      }
      if (currentValue !== lastSyncedValue) {
        writePendingLocal(opts.sessionId, currentValue);
        void sendNow(true);
      }
    },
  };
}
