import { beforeEach, describe, expect, it } from 'vitest';
import { makeApp, mockGateway, narratorJson, parseSse, withKey, type TestApp } from './helpers.js';

describe('Persistência de trabalhos de IA (pending_work) e trava otimista', () => {
  let t: TestApp;
  let sessionId: string;

  beforeEach(async () => {
    t = withKey(await makeApp(mockGateway()));
    sessionId = t.repos.sessions.create({
      title: 'Crônica Persistente',
      system_rules: 'Regras.',
      world_context: 'Mundo.',
    }).id;
    t.repos.pages.append(sessionId, {
      player_instruction: 'Abertura',
      generated_text: 'O herói chegou à cidade.',
    });
  });

  it('salva checkpoint incremental de página composta quando parte K falha e retoma sem re-gerar partes já pagas', async () => {
    // Parte 1 sucede; Parte 2 falha (sem resposta na fila do mockGateway)
    t.gateway.queue(narratorJson('Prosa da Parte 1.'));

    const res1 = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/next`,
      payload: {
        player_instruction: 'Esboço longo de 3 partes.',
        composed_shared_context: 'Noite chuvosa.',
        composed_part_titles: ['Chegada', 'Confronto', 'Desfecho'],
        composed_parts: ['Sub-prompt 1', 'Sub-prompt 2', 'Sub-prompt 3'],
      },
    });
    expect(res1.statusCode).toBe(200);
    expect(res1.body).toContain('event: error');

    // A página ainda não foi gravada no Tome, mas a Parte 1 está salva em pending_work.composed
    expect(t.repos.pages.listActive(sessionId)).toHaveLength(1);
    const detailAfterFail = (await t.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}` })).json();
    expect(detailAfterFail.pending_work.composed).toBeDefined();
    expect(detailAfterFail.pending_work.composed.payload.generated_parts).toEqual(['Prosa da Parte 1.']);
    expect(detailAfterFail.pending_work.composed.payload.parts).toHaveLength(3);
    expect(detailAfterFail.pending_work.composed.payload.error_message).toBeTruthy();

    // Agora enfileiramos apenas as Partes 2 e 3 e chamamos /composed/resume
    const callsBeforeResume = t.gateway.requests.length;
    t.gateway.queue(narratorJson('Prosa da Parte 2.'));
    t.gateway.queue(narratorJson('Prosa da Parte 3.'));

    const res2 = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/composed/resume`,
    });
    expect(res2.statusCode).toBe(200);
    const events = parseSse(res2.body);
    const statuses = events.filter((e) => e.event === 'status').map((e) => (e.data as { message: string }).message);
    expect(statuses).toEqual(['Narrando parte 2 de 3…', 'Narrando parte 3 de 3…']);

    // Apenas 2 chamadas à IA (Parte 2 e Parte 3 — Parte 1 não foi paga novamente!)
    expect(t.gateway.requests.length - callsBeforeResume).toBe(2);

    // Página consolidada gravada com as 3 partes e checkpoint limpo
    const pages = t.repos.pages.listActive(sessionId);
    expect(pages).toHaveLength(2);
    expect(pages[1]!.generated_text).toBe('Prosa da Parte 1.\n\nProsa da Parte 2.\n\nProsa da Parte 3.');
    expect(t.repos.pages.listParts(pages[1]!.id)).toHaveLength(3);
    expect(t.repos.pendingWork.get(sessionId, 'composed')).toBeUndefined();
  });

  it('persiste plano de decomposição em SQLite, aceita autosave via PUT e descarte via DELETE', async () => {
    t.gateway.queue(
      JSON.stringify({
        shared_context: 'Contexto inicial.',
        parts: [
          { title: 'Parte A', prompt: 'Acontecimento A.' },
          { title: 'Parte B', prompt: 'Acontecimento B.' },
        ],
      }),
    );

    const dec = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/decompose`,
      payload: { player_instruction: 'Esboço grande.' },
    });
    expect(dec.statusCode).toBe(200);

    const detail = (await t.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}` })).json();
    expect(detail.pending_work.decompose.payload.shared_context).toBe('Contexto inicial.');
    expect(detail.pending_work.decompose.payload.parts).toHaveLength(2);

    // Autosave de edição manual
    const put = await t.app.inject({
      method: 'PUT',
      url: `/api/sessions/${sessionId}/pending-work/decompose`,
      payload: {
        payload: {
          ...detail.pending_work.decompose.payload,
          shared_context: 'Contexto editado pelo autor.',
        },
      },
    });
    expect(put.statusCode).toBe(200);
    expect(t.repos.pendingWork.get(sessionId, 'decompose')?.payload.shared_context).toBe('Contexto editado pelo autor.');

    // Descarte explícito
    const del = await t.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${sessionId}/pending-work/decompose`,
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ deleted: true });
    expect(t.repos.pendingWork.get(sessionId, 'decompose')).toBeUndefined();
  });

  it('persiste compact/preview e compact/refine em SQLite e limpa ao consolidar no commit', async () => {
    t.repos.pages.append(sessionId, {
      player_instruction: 'Cena 2',
      generated_text: 'O herói entrou na taverna.',
    });

    t.gateway.queue('Sinopse inicial da página 1.');
    const preview = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/compact/preview`,
      payload: { covered_page_end_index: 1 },
    });
    expect(preview.statusCode).toBe(200);
    expect(t.repos.pendingWork.get(sessionId, 'compaction')?.payload.summary_text).toBe('Sinopse inicial da página 1.');

    // Autosave do título do volume
    await t.app.inject({
      method: 'PUT',
      url: `/api/sessions/${sessionId}/pending-work/compaction`,
      payload: {
        payload: {
          ...preview.json(),
          title: 'O Arco da Cidade',
        },
      },
    });

    // Refine preserva o título e atualiza a sinopse persistida
    t.gateway.queue('Sinopse refinada e enriquecida.');
    const refine = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/compact/refine`,
      payload: { current_summary: 'Sinopse inicial da página 1.', covered_page_end_index: 1 },
    });
    expect(refine.statusCode).toBe(200);
    expect(t.repos.pendingWork.get(sessionId, 'compaction')?.payload.summary_text).toBe('Sinopse refinada e enriquecida.');
    expect(t.repos.pendingWork.get(sessionId, 'compaction')?.payload.title).toBe('O Arco da Cidade');

    // Commit limpa pending_work.compaction
    const commit = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/compact/commit`,
      payload: {
        title: 'O Arco da Cidade',
        summary_text: 'Sinopse refinada e enriquecida.',
        covered_page_start_index: 1,
        covered_page_end_index: 1,
      },
    });
    expect(commit.statusCode).toBe(200);
    expect(t.repos.pendingWork.get(sessionId, 'compaction')).toBeUndefined();
  });

  it('persiste generate-brain e edit-brain em SQLite e limpa ao salvar participante ou cancelar diálogo', async () => {
    const dlg = t.repos.dialogues.create(sessionId, 'Elena', 'Persona base de Elena.');
    const participant = t.repos.dialogues.listParticipants(dlg.id)[0]!;

    t.gateway.queue(JSON.stringify({ dynamic_system_prompt: 'Persona editada pela IA.' }));
    const editRes = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${dlg.id}/participants/edit-brain`,
      payload: {
        npc_name: 'Elena',
        current_brain: 'Persona base de Elena.',
        participant_id: participant.id,
        hint: 'Agora está desconfiada.',
      },
    });
    expect(editRes.statusCode).toBe(200);
    const saved = t.repos.pendingWork.get(sessionId, 'npc_brain');
    expect(saved?.payload.generated_brain).toBe('Persona editada pela IA.');
    expect(saved?.payload.participant_id).toBe(participant.id);

    // Salvar participante limpa o rascunho pendente
    const putPart = await t.app.inject({
      method: 'PUT',
      url: `/api/dialogue/${dlg.id}/participants/${participant.id}`,
      payload: { dynamic_system_prompt: 'Persona editada pela IA.' },
    });
    expect(putPart.statusCode).toBe(200);
    expect(t.repos.pendingWork.get(sessionId, 'npc_brain')).toBeUndefined();
  });

  it('trava otimista (expected_last_page_id) recusa com 409 stale_state ANTES de chamar o Gemini', async () => {
    const staleId = '00000000-0000-7000-8000-000000000000';

    const rNext = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/next`,
      payload: { player_instruction: 'Sigo adiante.', expected_last_page_id: staleId },
    });
    expect(rNext.statusCode).toBe(409);
    expect(rNext.json().code).toBe('stale_state');

    const rDecompose = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/decompose`,
      payload: { player_instruction: 'Esboço longo.', expected_last_page_id: staleId },
    });
    expect(rDecompose.statusCode).toBe(409);
    expect(rDecompose.json().code).toBe('stale_state');

    const rCompact = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/compact/preview`,
      payload: { expected_last_page_id: staleId },
    });
    expect(rCompact.statusCode).toBe(409);
    expect(rCompact.json().code).toBe('stale_state');

    // Nenhuma chamada ao Gemini foi feita!
    expect(t.gateway.requests).toHaveLength(0);
  });

  it('state_rev avança a cada mutação e GET /api/sessions/:id/events emite hello + catchup quando since < rev', async () => {
    const d0 = (await t.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}` })).json();
    expect(typeof d0.state_rev).toBe('number');

    await t.app.inject({
      method: 'PUT',
      url: `/api/sessions/${sessionId}/draft`,
      payload: { draft_prompt: 'Rascunho teste' },
    });
    const d1 = (await t.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}` })).json();
    expect(d1.state_rev).toBeGreaterThan(d0.state_rev);

    // Conecta via HTTP real com AbortController para encerrar o stream após ler hello + catchup
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = t.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sessionId}/events?since=0`, {
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (!buf.includes('event: sync')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    ac.abort();
    expect(buf).toContain('event: hello');
    expect(buf).toContain('event: sync');
    expect(buf).toContain('"reason":"catchup"');
  });
});
