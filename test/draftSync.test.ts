// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLocalDraft, createDraftSync, draftStorageKey, type DraftStatus } from '../client/draftSync';

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createDraftSync', () => {
  it('agrupa digitações no debounce, salva no servidor e limpa pendência local ao confirmar', async () => {
    const saved: Array<{ text: string; keepalive: boolean }> = [];
    const statuses: DraftStatus[] = [];
    const sync = createDraftSync({
      sessionId: 'sess-1',
      serverDraft: '',
      debounceMs: 500,
      onStatusChange: (s) => statuses.push(s),
      saveFn: async (text, opts) => {
        saved.push({ text, keepalive: opts.keepalive });
      },
    });

    sync.onChange('Olá');
    sync.onChange('Olá mundo');
    expect(sync.value).toBe('Olá mundo');
    expect(sync.status).toBe('saving');
    expect(JSON.parse(localStorage.getItem(draftStorageKey('sess-1'))!).text).toBe('Olá mundo');
    expect(saved).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(500);
    expect(saved).toEqual([{ text: 'Olá mundo', keepalive: false }]);
    expect(sync.status).toBe('saved');
    expect(localStorage.getItem(draftStorageKey('sess-1'))).toBeNull();
    expect(statuses).toEqual(['saving', 'saved']);

    sync.dispose();
  });

  it('usa o valor do servidor quando não há pendência local (sincronização entre aparelhos) e inicia como saved', () => {
    const saveFn = vi.fn(async () => {});
    const sync = createDraftSync({
      sessionId: 'sess-2',
      serverDraft: 'Rascunho escrito no celular',
      saveFn,
    });
    expect(sync.value).toBe('Rascunho escrito no celular');
    expect(sync.status).toBe('saved');
    expect(saveFn).not.toHaveBeenCalled();
    sync.dispose();
  });

  it('mantém pendência local em caso de erro e re-sincroniza ao reabrir a crônica', async () => {
    const sync1 = createDraftSync({
      sessionId: 'sess-3',
      serverDraft: '',
      debounceMs: 200,
      saveFn: async () => {
        throw new Error('offline');
      },
    });

    sync1.onChange('Texto offline');
    await vi.advanceTimersByTimeAsync(200);
    expect(sync1.status).toBe('error');
    expect(JSON.parse(localStorage.getItem(draftStorageKey('sess-3'))!).text).toBe('Texto offline');
    sync1.dispose();

    // Ao reabrir a sessão com rede restaurada, restaura a pendência local e envia para o servidor
    const calls: string[] = [];
    const sync2 = createDraftSync({
      sessionId: 'sess-3',
      serverDraft: '',
      saveFn: async (text) => {
        calls.push(text);
      },
    });
    expect(sync2.value).toBe('Texto offline');
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(['Texto offline']);
    expect(sync2.status).toBe('saved');
    expect(localStorage.getItem(draftStorageKey('sess-3'))).toBeNull();
    sync2.dispose();
  });

  it('clearConfirmed zera valor, cancela debounce e remove pendência local sem disparar PUT', async () => {
    const saveFn = vi.fn(async () => {});
    const sync = createDraftSync({
      sessionId: 'sess-4',
      serverDraft: 'Inicial',
      debounceMs: 500,
      saveFn,
    });

    sync.onChange('Editado e enviado');
    sync.clearConfirmed();
    await vi.advanceTimersByTimeAsync(1000);

    expect(sync.value).toBe('');
    expect(sync.status).toBe('idle');
    expect(localStorage.getItem(draftStorageKey('sess-4'))).toBeNull();
    expect(saveFn).not.toHaveBeenCalled();
    sync.dispose();
  });

  it('faz flush com keepalive ao disparar dispose ou pagehide com edição pendente', () => {
    const calls: Array<{ text: string; keepalive: boolean }> = [];
    const sync = createDraftSync({
      sessionId: 'sess-5',
      serverDraft: '',
      debounceMs: 500,
      saveFn: async (text, opts) => {
        calls.push({ text, keepalive: opts.keepalive });
      },
    });

    sync.onChange('Digitando antes de sair');
    sync.dispose();
    expect(calls).toEqual([{ text: 'Digitando antes de sair', keepalive: true }]);
    clearLocalDraft('sess-5');
    expect(localStorage.getItem(draftStorageKey('sess-5'))).toBeNull();
  });

  it('reconcileWithServer adota servidor quando mais novo e preserva rascunho local quando mais novo', async () => {
    const pushed: string[] = [];
    const sync = createDraftSync({
      sessionId: 'sess-6',
      serverDraft: 'Inicial',
      serverUpdatedAt: 1000,
      debounceMs: 500,
      saveFn: async (text) => {
        pushed.push(text);
      },
    });

    // Servidor tem versão mais nova (ts=2000 > local=1000) -> adota servidor
    expect(sync.reconcileWithServer('Do celular', 2000)).toBe(true);
    expect(sync.value).toBe('Do celular');
    expect(pushed).toHaveLength(0);

    // Usuário edita localmente (ts = Date.now(), bem maior que 2000)
    sync.onChange('Editado aqui no PC');
    // Servidor ainda está em ts=2000 -> cliente preserva edição local e envia para o servidor
    expect(sync.reconcileWithServer('Do celular', 2000)).toBe(false);
    expect(sync.value).toBe('Editado aqui no PC');
    await Promise.resolve();
    expect(pushed).toEqual(['Editado aqui no PC']);

    sync.dispose();
  });
});
