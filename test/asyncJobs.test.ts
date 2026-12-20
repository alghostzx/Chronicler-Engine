import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { createRepositories } from '../src/db/index.js';
import type { GeminiGateway, GenerateRequest } from '../src/ai/gateway.js';
import { narratorJson, parseSse } from './helpers.js';

/** Gateway controlável passo a passo para simular streaming lento, desconexão e cancelamento. */
function makeControllableGateway() {
  const pending: {
    req: GenerateRequest;
    push: (chunk: string) => void;
    end: () => void;
    fail: (err: Error) => void;
    aborted: () => boolean;
  }[] = [];

  const gateway: GeminiGateway = {
    async listModels() {
      return [{ id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', inputTokenLimit: 1_000_000, outputTokenLimit: 65536 }];
    },
    async countTokens() {
      return 100;
    },
    async synthesize() {
      return { data: Buffer.alloc(0), mimeType: 'audio/wav' };
    },
    async *streamGenerate(req) {
      const queue: string[] = [];
      let done = false;
      let err: Error | null = null;
      let wake: (() => void) | null = null;
      const notify = () => {
        const w = wake;
        wake = null;
        w?.();
      };

      pending.push({
        req,
        push: (c) => {
          queue.push(c);
          notify();
        },
        end: () => {
          done = true;
          notify();
        },
        fail: (e) => {
          err = e;
          notify();
        },
        aborted: () => Boolean(req.signal?.aborted),
      });

      req.signal?.addEventListener('abort', notify, { once: true });

      while (!done && !err) {
        if (req.signal?.aborted) throw req.signal.reason ?? new Error('aborted');
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        await new Promise<void>((r) => {
          wake = r;
        });
      }
      if (req.signal?.aborted) throw req.signal.reason ?? new Error('aborted');
      while (queue.length > 0) yield queue.shift()!;
      if (err) throw err;
    },
  };

  return { gateway, pending };
}

async function waitFor<T>(
  fn: () => Promise<T | undefined | null | false> | T | undefined | null | false,
  ms = 3000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('Timeout esperando condição em asyncJobs.test');
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('Jobs assíncronos no servidor (desconexão, reconexão SSE e cancelamento)', () => {
  let closeApp: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await closeApp?.();
    closeApp = undefined;
  });

  async function setupServer() {
    const ctrl = makeControllableGateway();
    const repos = createRepositories(openDatabase(':memory:'));
    repos.settings.set('gemini_api_key', 'test-key');
    const session = repos.sessions.create({
      title: 'Crônica Assíncrona',
      system_rules: 'Regras.',
      world_context: 'Mundo.',
    });
    const app = await buildApp(loadConfig({ PUBLIC_DIR: '/inexistente' }), {
      repos,
      gatewayFactory: () => ctrl.gateway,
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    closeApp = () => app.close();
    return { app, repos, session, base, ctrl };
  }

  it('desconectar o cliente no meio da geração NÃO cancela o job; reconectar recebe replay + continuação e grava no banco', async () => {
    const { repos, session, base, ctrl } = await setupServer();

    // Cliente 1 inicia geração e desconecta (simula F5 / tela bloqueada) logo após receber 1º trecho
    const ac1 = new AbortController();
    const fetch1 = fetch(`${base}/api/sessions/${session.id}/narrative/next`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ player_instruction: 'Entre na torre.' }),
      signal: ac1.signal,
    }).catch(() => null);

    const turn = await waitFor(() => ctrl.pending[0]);
    turn.push('{"narrative_text":"Primeira metade da cena. ');

    // Aguarda acumular no servidor
    await waitFor(async () => {
      const r = await fetch(`${base}/api/sessions/${session.id}`);
      const d = (await r.json()) as { active_job?: { text: string; status: string } | null };
      return d.active_job?.status === 'running' && d.active_job.text.includes('Primeira metade') ? d.active_job : null;
    });

    // Cliente 1 cai (F5)
    ac1.abort();
    await fetch1;
    await new Promise((r) => setTimeout(r, 40));

    // O job NÃO foi abortado no servidor!
    expect(turn.aborted()).toBe(false);

    // Cliente 2 reconecta via GET /active-job/stream
    const streamRes = await fetch(`${base}/api/sessions/${session.id}/active-job/stream`, {
      headers: { Accept: 'text/event-stream' },
    });
    expect(streamRes.status).toBe(200);

    // Conclui o JSON no servidor
    turn.push('Segunda metade concluída.","dialogue_trigger":{"activate":false}}');
    turn.end();

    const body = await streamRes.text();
    const events = parseSse(body);
    const chunks = events
      .filter((e) => e.event === 'chunk')
      .map((e) => (e.data as { text: string }).text)
      .join('');
    expect(chunks).toContain('Primeira metade da cena.');
    expect(chunks).toContain('Segunda metade concluída.');
    expect(events.some((e) => e.event === 'page')).toBe(true);
    expect(events.some((e) => e.event === 'done')).toBe(true);

    // Página gravada atomicamente no SQLite e active_job limpo após conclusão
    const pages = repos.pages.listActive(session.id);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.generated_text).toBe('Primeira metade da cena. Segunda metade concluída.');
    const afterRes = await (await fetch(`${base}/api/sessions/${session.id}`)).json() as { active_job: unknown };
    expect(afterRes.active_job).toBeNull();
  });

  it('POST /active-job/cancel aborta o job em 1 clique sem gravar nada parcial no banco', async () => {
    const { repos, session, base, ctrl } = await setupServer();

    const streamPromise = fetch(`${base}/api/sessions/${session.id}/narrative/next`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ player_instruction: 'Cena cancelada.' }),
    }).then((r) => r.text());

    const turn = await waitFor(() => ctrl.pending[0]);
    turn.push('{"narrative_text":"Texto parcial que será descartado');

    const cancelRes = await fetch(`${base}/api/sessions/${session.id}/active-job/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toEqual({ cancelled: true });
    expect(turn.aborted()).toBe(true);

    const sseBody = await streamPromise;
    const events = parseSse(sseBody);
    expect(events.some((e) => e.event === 'cancelled')).toBe(true);
    expect(events.some((e) => e.event === 'page')).toBe(false);
    expect(repos.pages.listActive(session.id)).toHaveLength(0);
  });

  it('decomposição concluída após desconexão fica retida em active_job até ser dispensada via DELETE /active-job', async () => {
    const { session, base, ctrl } = await setupServer();

    const ac = new AbortController();
    const req1 = fetch(`${base}/api/sessions/${session.id}/narrative/decompose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player_instruction: 'Esboço longo para decompor.', target_parts: 2 }),
      signal: ac.signal,
    }).catch(() => null);

    const turn = await waitFor(() => ctrl.pending[0]);
    // Cliente dá F5 antes da resposta chegar
    ac.abort();
    await req1;

    // Servidor termina a decomposição em segundo plano
    turn.push(
      JSON.stringify({
        shared_context: 'Contexto retido.',
        parts: [
          { title: 'P1', prompt: 'Sub 1' },
          { title: 'P2', prompt: 'Sub 2' },
        ],
      }),
    );
    turn.end();

    // Ao voltar, GET /api/sessions/:id traz active_job com status='completed' e o plano pronto
    const snap = await waitFor(async () => {
      const r = await fetch(`${base}/api/sessions/${session.id}`);
      const d = (await r.json()) as {
        active_job?: { kind: string; status: string; result?: { shared_context: string; parts: unknown[] } } | null;
      };
      return d.active_job?.status === 'completed' ? d.active_job : null;
    });
    expect(snap.kind).toBe('decompose');
    expect(snap.result?.shared_context).toBe('Contexto retido.');
    expect(snap.result?.parts).toHaveLength(2);

    // Dispensa o resultado retido
    const delRes = await fetch(`${base}/api/sessions/${session.id}/active-job`, { method: 'DELETE' });
    expect(await delRes.json()).toEqual({ dismissed: true });
    const after = (await (await fetch(`${base}/api/sessions/${session.id}`)).json()) as { active_job: unknown };
    expect(after.active_job).toBeNull();
  });

  it('erro ocorrido enquanto nenhum cliente estava conectado fica retido para avisar ao voltar', async () => {
    const { session, base, ctrl } = await setupServer();

    const ac = new AbortController();
    const req1 = fetch(`${base}/api/sessions/${session.id}/narrative/next`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ player_instruction: 'Cena com falha.' }),
      signal: ac.signal,
    }).catch(() => null);

    const turn = await waitFor(() => ctrl.pending[0]);
    ac.abort();
    await req1;
    await new Promise((r) => setTimeout(r, 40));

    // Falha no Gemini sem nenhum subscriber conectado
    turn.fail(new Error('quota excedida'));

    const errJob = await waitFor(async () => {
      const r = await fetch(`${base}/api/sessions/${session.id}`);
      const d = (await r.json()) as { active_job?: { status: string; error?: string } | null };
      return d.active_job?.status === 'error' ? d.active_job : null;
    });
    expect(errJob.error).toContain('quota excedida');
  });

  it('mantém compatibilidade com narratorJson normal e 404 em /active-job/stream quando não há job', async () => {
    const { session, base, ctrl } = await setupServer();
    const none = await fetch(`${base}/api/sessions/${session.id}/active-job/stream`);
    expect(none.status).toBe(404);

    const p = fetch(`${base}/api/sessions/${session.id}/narrative/next`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ player_instruction: 'Ação simples.' }),
    }).then((r) => r.text());

    const turn = await waitFor(() => ctrl.pending[0]);
    turn.push(narratorJson('Prosa normal.'));
    turn.end();

    const body = await p;
    expect(parseSse(body).some((e) => e.event === 'page')).toBe(true);
  });

  it('página composta sobrevive a desconexão durante a Parte 1, grava ambas as partes e aceita reconexão na Parte 2', async () => {
    const { repos, session, base, ctrl } = await setupServer();

    const ac1 = new AbortController();
    const req1 = fetch(`${base}/api/sessions/${session.id}/narrative/next`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        player_instruction: 'Prompt composto longo.',
        composed_shared_context: 'Contexto compartilhado.',
        composed_parts: ['Sub 1', 'Sub 2'],
        composed_part_titles: ['Abertura', 'Conclusão'],
      }),
      signal: ac1.signal,
    }).catch(() => null);

    const turn1 = await waitFor(() => ctrl.pending[0]);
    turn1.push('{"narrative_text":"Prosa da Parte 1.","dialogue_trigger":{"activate":false}}');
    // Simula queda do proxy exatamente enquanto a Parte 1 termina e a Parte 2 começa
    ac1.abort();
    await req1;
    turn1.end();

    // Parte 2 inicia automaticamente no servidor mesmo sem cliente conectado!
    const turn2 = await waitFor(() => ctrl.pending[1]);
    expect(turn2.aborted()).toBe(false);

    // Cliente reconecta durante a Parte 2
    const stream2 = await fetch(`${base}/api/sessions/${session.id}/active-job/stream`, {
      headers: { Accept: 'text/event-stream' },
    });
    expect(stream2.status).toBe(200);

    turn2.push('{"narrative_text":"Prosa da Parte 2.","dialogue_trigger":{"activate":false}}');
    turn2.end();

    const body2 = await stream2.text();
    const events2 = parseSse(body2);
    expect(events2.some((e) => e.event === 'page')).toBe(true);

    const pages = repos.pages.listActive(session.id);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.parts_count).toBe(2);
    expect(pages[0]!.generated_text).toBe('Prosa da Parte 1.\n\nProsa da Parte 2.');
    expect(repos.pages.listParts(pages[0]!.id).map((p) => p.title)).toEqual(['Abertura', 'Conclusão']);
  });
});
