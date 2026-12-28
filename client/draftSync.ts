/**
 * Autosave do rascunho de prompt de página nova (por crônica).
 *
 * Estratégia:
 * - Fonte da verdade: servidor (`sessions.draft_prompt` + `sessions.draft_updated_at`, via `PUT /api/sessions/:id/draft`).
 * - Debounce curto (~500 ms) para não bombardear o servidor a cada tecla.
 * - Fallback local imediato (`localStorage` com timestamp): gravado enquanto há edição pendente ainda não
 *   confirmada pelo servidor e removido assim que a versão mais recente é confirmada (`200 OK`).
 * - Reconciliação (`reconcileWithServer`): o servidor vence sempre, exceto quando o rascunho local tem
 *   timestamp estritamente mais novo que `serverUpdatedAt`.
 * - Flush com `keepalive: true` em `pagehide` e ao desmontar a tela (`dispose()`).
 */

export type DraftStatus = 'idle' | 'saving' | 'saved' | 'error';

export interface DraftSyncOptions {
  sessionId: string;
  /** Valor inicial vindo do servidor (`session.draft_prompt`). */
  serverDraft: string;
  /** Timestamp (epoch ms) do rascunho inicial vindo do servidor (`session.draft_updated_at`). */
  serverUpdatedAt?: number;
  /** Intervalo de debounce em ms (padrão: 500). */
  debounceMs?: number;
  /** Callback chamado sempre que o status visual mudar. */
  onStatusChange?: (status: DraftStatus) => void;
  /** Função de envio injetável (para testes). Padrão: `fetch` para `/api/sessions/:id/draft`. */
  saveFn?: (text: string, opts: { keepalive: boolean; updatedAt: number }) => Promise<void>;
}

const KEY_PREFIX = 'chronicler:draft:';
const MAX_DRAFT_LEN = 20_000;

interface StoredLocalDraft {
  text: string;
  updatedAt: number;
}

export function draftStorageKey(sessionId: string): string {
  return `${KEY_PREFIX}${sessionId}`;
}

function readPendingLocal(sessionId: string): StoredLocalDraft | null {
  try {
    const raw = localStorage.getItem(draftStorageKey(sessionId));
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && typeof (parsed as StoredLocalDraft).text === 'string') {
        const rec = parsed as StoredLocalDraft;
        return { text: rec.text, updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : Date.now() };
      }
    } catch {
      // Compatibilidade com entradas antigas salvas como texto puro
    }
    return { text: raw, updatedAt: Date.now() };
  } catch {
    return null;
  }
}

function writePendingLocal(sessionId: string, text: string, updatedAt: number): void {
  try {
    localStorage.setItem(draftStorageKey(sessionId), JSON.stringify({ text, updatedAt }));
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

async function defaultSave(sessionId: string, text: string, keepalive: boolean, updatedAt: number): Promise<void> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/draft`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draft_prompt: text, updated_at: updatedAt }),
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
  /** Timestamp local da última edição não confirmada (0 se sincronizado). */
  readonly localUpdatedAt: number;
  /** Chamado a cada evento `input` na textarea do prompt de página nova. */
  onChange(text: string): void;
  /**
   * Reconcilia o estado local com uma leitura mais recente do servidor.
   * Regra: o servidor vence sempre, exceto quando há rascunho local com timestamp mais novo que `serverUpdatedAt`.
   * Retorna `true` se o valor local foi substituído pelo do servidor.
   */
  reconcileWithServer(serverDraft: string, serverUpdatedAt: number): boolean;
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
  const saveFn =
    opts.saveFn ?? ((text, { keepalive, updatedAt }) => defaultSave(opts.sessionId, text, keepalive, updatedAt));

  const serverInitUpdatedAt = opts.serverUpdatedAt ?? 0;
  const pendingLocal = readPendingLocal(opts.sessionId);
  const useLocal = pendingLocal !== null && pendingLocal.updatedAt > serverInitUpdatedAt;

  let currentValue = useLocal ? pendingLocal.text : opts.serverDraft;
  let lastSyncedValue = opts.serverDraft;
  let localUpdatedAt = useLocal ? pendingLocal.updatedAt : serverInitUpdatedAt;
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
    const ts = localUpdatedAt || Date.now();
    setStatus('saving');
    try {
      await saveFn(toSend, { keepalive, updatedAt: ts });
      if (mySeq !== seq) return; // Houve edição mais recente enquanto o PUT estava em voo.
      lastSyncedValue = toSend;
      clearLocalDraft(opts.sessionId);
      setStatus(toSend.trim() === '' ? 'idle' : 'saved');
    } catch {
      if (mySeq !== seq) return;
      writePendingLocal(opts.sessionId, currentValue, ts);
      setStatus('error');
    }
  };

  // Se havia pendência local obsoleta (mais antiga que o servidor), descarta; se for mais nova, sincroniza já.
  if (pendingLocal !== null) {
    if (!useLocal || pendingLocal.text === opts.serverDraft) {
      clearLocalDraft(opts.sessionId);
    } else {
      void sendNow(false);
    }
  }

  const onPageHide = (): void => {
    if (currentValue !== lastSyncedValue) {
      writePendingLocal(opts.sessionId, currentValue, localUpdatedAt || Date.now());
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
    get localUpdatedAt(): number {
      return localUpdatedAt;
    },
    onChange(text: string): void {
      currentValue = text;
      localUpdatedAt = Date.now();
      seq++;
      if (text === lastSyncedValue) {
        cancelTimer();
        clearLocalDraft(opts.sessionId);
        setStatus(text.trim() === '' ? 'idle' : 'saved');
        return;
      }
      writePendingLocal(opts.sessionId, text, localUpdatedAt);
      setStatus('saving');
      cancelTimer();
      timer = setTimeout(() => {
        timer = null;
        void sendNow(false);
      }, debounceMs);
    },
    reconcileWithServer(serverDraft: string, serverUpdatedAt: number): boolean {
      const hasNewerLocal = currentValue !== serverDraft && localUpdatedAt > serverUpdatedAt;
      if (hasNewerLocal) {
        lastSyncedValue = serverDraft;
        void sendNow(false);
        return false;
      }
      if (serverDraft === currentValue) {
        lastSyncedValue = serverDraft;
        if (serverUpdatedAt > localUpdatedAt) localUpdatedAt = serverUpdatedAt;
        clearLocalDraft(opts.sessionId);
        setStatus(currentValue.trim() === '' ? 'idle' : 'saved');
        return false;
      }
      cancelTimer();
      seq++;
      currentValue = serverDraft;
      lastSyncedValue = serverDraft;
      localUpdatedAt = serverUpdatedAt;
      clearLocalDraft(opts.sessionId);
      setStatus(serverDraft.trim() === '' ? 'idle' : 'saved');
      return true;
    },
    clearConfirmed(): void {
      cancelTimer();
      seq++;
      currentValue = '';
      lastSyncedValue = '';
      localUpdatedAt = Date.now();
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
        writePendingLocal(opts.sessionId, currentValue, localUpdatedAt || Date.now());
        void sendNow(true);
      }
    },
  };
}
