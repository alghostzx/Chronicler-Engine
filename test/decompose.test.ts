import { beforeEach, describe, expect, it } from 'vitest';
import { detectCascadeStartIndex } from '../client/views/session/composedPartsModals.js';
import { buildComposedNarratorRequest } from '../src/ai/contextBuilder.js';
import {
  buildComposedPartInstruction,
  buildDecomposeRequest,
  DECOMPOSE_RECENT_CHAR_BUDGET,
  parseDecomposeResponse,
  selectRecentPagesForDecompose,
} from '../src/ai/promptDecomposer.js';
import { makeApp, mockGateway, narratorJson, parseSse, withKey, type TestApp } from './helpers.js';

describe('promptDecomposer (unit)', () => {
  it('envia páginas recentes inteiras respeitando teto de 20.000 chars (regra >50%), sem números de página e disableCache: true', () => {
    // Cenário A: x-1=5000, x-2=3000, x-3=15000, x-4=3000 -> x-3 teria 12000/15000 (80% > 50%), então entra inteira; x-4 fica de fora
    const scenarioA = [
      { order_index: 1, generated_text: 'A'.repeat(3000) }, // x-4
      { order_index: 2, generated_text: 'B'.repeat(15000) }, // x-3
      { order_index: 3, generated_text: 'C'.repeat(3000) }, // x-2
      { order_index: 4, generated_text: 'D'.repeat(5000) }, // x-1
    ];
    const pickedA = selectRecentPagesForDecompose(scenarioA, DECOMPOSE_RECENT_CHAR_BUDGET);
    expect(pickedA.map((p) => p.order_index)).toEqual([2, 3, 4]);

    // Cenário B: x-1=18000, x-2=5000, x-3=2000 -> x-2 teria 2000/5000 (40% <= 50%), então fica de fora; entra só x-1
    const scenarioB = [
      { order_index: 1, generated_text: 'X'.repeat(2000) }, // x-3
      { order_index: 2, generated_text: 'Y'.repeat(5000) }, // x-2
      { order_index: 3, generated_text: 'Z'.repeat(18000) }, // x-1
    ];
    const pickedB = selectRecentPagesForDecompose(scenarioB, DECOMPOSE_RECENT_CHAR_BUDGET);
    expect(pickedB.map((p) => p.order_index)).toEqual([3]);

    // Fronteira exata de 50%: x-1=15000, x-2=10000 -> restante 5000 = exatamente 50% (não é >50%), fica de fora
    const exactHalf = [
      { order_index: 1, generated_text: 'M'.repeat(10000) },
      { order_index: 2, generated_text: 'N'.repeat(15000) },
    ];
    expect(selectRecentPagesForDecompose(exactHalf, DECOMPOSE_RECENT_CHAR_BUDGET).map((p) => p.order_index)).toEqual([2]);

    // Página x-1 composta de 28.000 chars: restante 20000/28000 (71% > 50%) -> entra inteira e para
    const largeFirst = [
      { order_index: 1, generated_text: 'P'.repeat(2000) },
      { order_index: 2, generated_text: 'Q'.repeat(28000) },
    ];
    expect(selectRecentPagesForDecompose(largeFirst, DECOMPOSE_RECENT_CHAR_BUDGET).map((p) => p.order_index)).toEqual([2]);

    const req = buildDecomposeRequest({
      model: 'gemini-4-hydrogen',
      recentPages: scenarioA,
      playerInstruction: 'Narre cinco dias na torre.',
      guidance: 'Junte os dias 1 e 2.',
    });
    expect(req.disableCache).toBe(true);
    expect(req.responseJsonSchema).toBeDefined();
    expect(req.userText).not.toContain('A'.repeat(100));
    expect(req.userText).toContain('B'.repeat(15000));
    expect(req.userText).toContain('C'.repeat(3000));
    expect(req.userText).toContain('D'.repeat(5000));
    expect(req.userText).not.toMatch(/Página \d+/);
    expect(req.userText).toContain('Junte os dias 1 e 2.');
    expect(req.userText).not.toContain('# QUANTIDADE DE PARTES');
    const schema = req.responseJsonSchema as { properties: { parts: { minItems: number; maxItems: number } } };
    expect(schema.properties.parts.minItems).toBe(2);
    expect(schema.properties.parts.maxItems).toBe(10);
  });

  it('quando targetParts é informado, fixa minItems/maxItems no schema e instrui quantidade exata', () => {
    const req = buildDecomposeRequest({
      model: 'gemini-4-hydrogen',
      recentPages: [],
      playerInstruction: 'Narre quatro etapas.',
      targetParts: 4,
    });
    expect(req.userText).toContain('# QUANTIDADE DE PARTES\nDivida o esboço em EXATAMENTE 4 partes.');
    const schema = req.responseJsonSchema as { properties: { parts: { minItems: number; maxItems: number } } };
    expect(schema.properties.parts.minItems).toBe(4);
    expect(schema.properties.parts.maxItems).toBe(4);
  });

  it('valida JSON retornado pelo Planejador', () => {
    const parsed = parseDecomposeResponse(
      JSON.stringify({
        shared_context: '  Alric está com o braço direito imobilizado.  ',
        parts: [
          { title: 'Dia 1', prompt: 'Lutas do dia 1.' },
          { title: 'Dia 2', prompt: 'Lutas do dia 2.' },
        ],
      }),
    );
    expect(parsed.shared_context).toBe('Alric está com o braço direito imobilizado.');
    expect(parsed.parts).toHaveLength(2);
    expect(() => parseDecomposeResponse('não é json')).toThrow(/JSON válido/);
    expect(() =>
      parseDecomposeResponse(JSON.stringify({ shared_context: '', parts: [{ title: 'Só 1', prompt: 'x' }] })),
    ).toThrow(/ao menos 2 partes/);
  });

  it('monta instrução composta com guardas de continuidade, encerramento e proibição de Modo Diálogo nas intermediárias', () => {
    const p1 = buildComposedPartInstruction({
      partPrompt: 'Cena inicial.',
      partIndex: 1,
      totalParts: 3,
    });
    expect(p1).toContain('[Parte 1 de 3 de uma mesma página composta]');
    expect(p1).toContain('primeira de 3 partes');
    expect(p1).toContain('NÃO ative o Modo Diálogo');
    expect(p1).toContain('dialogue_trigger.activate deve ser obrigatoriamente false');

    const p2 = buildComposedPartInstruction({
      partPrompt: 'Cena do meio.',
      partIndex: 2,
      totalParts: 3,
    });
    expect(p2).toContain('Parte 2 de 3');
    expect(p2).toContain('# PARTES JÁ NARRADAS DESTA PÁGINA COMPOSTA');
    expect(p2).toContain('Continue de forma fluida e imediata');
    expect(p2).toContain('NÃO ative o Modo Diálogo');

    const p3 = buildComposedPartInstruction({
      partPrompt: 'Cena final.',
      partIndex: 3,
      totalParts: 3,
    });
    expect(p3).toContain('última parte (Parte 3 de 3)');
    expect(p3).toContain('# PARTES JÁ NARRADAS DESTA PÁGINA COMPOSTA');
    expect(p3).not.toContain('NÃO ative o Modo Diálogo');
  });

  it('buildComposedNarratorRequest posiciona shared_context antes das partes geradas preservando prefixo idêntico para cache', () => {
    const session = { system_rules: 'Regras.', world_context: 'Arena.' };
    const precedingPages = [{ order_index: 1, generated_text: 'Página anterior.' }];
    const sharedContext = 'Sem ring out nesta arena.';

    const r1 = buildComposedNarratorRequest({
      session,
      precedingPages,
      sharedContext,
      generatedParts: [],
      partInstruction: 'Instrução 1.',
    });
    const r2 = buildComposedNarratorRequest({
      session,
      precedingPages,
      sharedContext,
      generatedParts: ['Texto parte 1.'],
      partInstruction: 'Instrução 2.',
    });
    const r3 = buildComposedNarratorRequest({
      session,
      precedingPages,
      sharedContext,
      generatedParts: ['Texto parte 1.', 'Texto parte 2.'],
      partInstruction: 'Instrução 3.',
    });

    const marker = '# CONTEXTO COMPARTILHADO DESTA PÁGINA COMPOSTA (aplica-se a todas as partes)\nSem ring out nesta arena.';
    const idx1 = r1.userText.indexOf(marker);
    const idx2 = r2.userText.indexOf(marker);
    const idx3 = r3.userText.indexOf(marker);
    expect(idx1).toBeGreaterThan(0);
    // Prefixo até o final do contexto compartilhado é byte-a-byte idêntico nas 3 partes
    expect(r1.userText.slice(0, idx1 + marker.length)).toBe(r2.userText.slice(0, idx2 + marker.length));
    expect(r2.userText.slice(0, idx2 + marker.length)).toBe(r3.userText.slice(0, idx3 + marker.length));

    // Partes já geradas vêm DEPOIS do contexto compartilhado (e não aparecem na Parte 1)
    expect(r1.userText).not.toContain('# PARTES JÁ NARRADAS DESTA PÁGINA COMPOSTA');
    expect(r2.userText.indexOf('# PARTES JÁ NARRADAS DESTA PÁGINA COMPOSTA')).toBeGreaterThan(idx2);
    expect(r3.userText.indexOf('Texto parte 1.')).toBeLessThan(r3.userText.indexOf('Texto parte 2.'));
  });

  it('detectCascadeStartIndex calcula corretamente o ponto de corte da cascata em todos os cenários', () => {
    const orig = [{ prompt: 'P1' }, { prompt: 'P2' }, { prompt: 'P3' }];

    // Sem alterações -> Parte 1 (hasChanges: false)
    expect(detectCascadeStartIndex('ctx', 'ctx', orig, [{ prompt: 'P1' }, { prompt: 'P2' }, { prompt: 'P3' }])).toEqual({
      startIndex: 1,
      isTruncateOnly: false,
      hasChanges: false,
    });

    // shared_context alterado -> sempre Parte 1
    expect(detectCascadeStartIndex('ctx', 'ctx novo', orig, [{ prompt: 'P1' }, { prompt: 'P2' }, { prompt: 'P3' }])).toEqual({
      startIndex: 1,
      isTruncateOnly: false,
      hasChanges: true,
    });

    // Sub-prompt da Parte 2 e Parte 3 alterados -> Parte 2
    expect(detectCascadeStartIndex('ctx', 'ctx', orig, [{ prompt: 'P1' }, { prompt: 'P2 edit' }, { prompt: 'P3 edit' }])).toEqual({
      startIndex: 2,
      isTruncateOnly: false,
      hasChanges: true,
    });

    // Adicionou Parte 4 ao final sem alterar 1..3 -> gera só Parte 4
    expect(
      detectCascadeStartIndex('ctx', 'ctx', orig, [{ prompt: 'P1' }, { prompt: 'P2' }, { prompt: 'P3' }, { prompt: 'P4' }]),
    ).toEqual({
      startIndex: 4,
      isTruncateOnly: false,
      hasChanges: true,
    });

    // Removeu Parte 3 sem alterar 1..2 -> truncamento puro (sem IA)
    expect(detectCascadeStartIndex('ctx', 'ctx', orig, [{ prompt: 'P1' }, { prompt: 'P2' }])).toEqual({
      startIndex: 3,
      isTruncateOnly: true,
      hasChanges: true,
    });
  });
});

describe('Decompositor de Prompt e Página Composta (rotas)', () => {
  let t: TestApp;
  let sessionId: string;

  beforeEach(async () => {
    t = withKey(await makeApp(mockGateway()));
    sessionId = t.repos.sessions.create({
      title: 'Alric Dakeen',
      system_rules: 'Regras do narrador.',
      world_context: 'Arena Celestial.',
    }).id;
    t.repos.pages.append(sessionId, {
      player_instruction: 'Chegada ao 60º andar',
      generated_text: 'Os três chegaram ao hotel do 60º andar.',
    });
  });

  it('POST /api/sessions/:id/narrative/decompose retorna shared_context e parts (com suporte a target_parts)', async () => {
    t.gateway.queue(
      JSON.stringify({
        shared_context: 'Vitórias em 1 golpe.',
        parts: [
          { title: 'Dia 1', prompt: 'Manhã e tarde do dia 1.' },
          { title: 'Dia 2', prompt: 'Manhã e tarde do dia 2.' },
          { title: 'Dia 3', prompt: 'Manhã e tarde do dia 3.' },
        ],
      }),
    );
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/decompose`,
      payload: { player_instruction: 'Narre três dias de lutas.', target_parts: 3 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      shared_context: 'Vitórias em 1 golpe.',
      parts: [
        { title: 'Dia 1', prompt: 'Manhã e tarde do dia 1.' },
        { title: 'Dia 2', prompt: 'Manhã e tarde do dia 2.' },
        { title: 'Dia 3', prompt: 'Manhã e tarde do dia 3.' },
      ],
    });
    expect(t.gateway.requests[0]!.disableCache).toBe(true);
    expect(t.gateway.requests[0]!.userText).toContain('Os três chegaram ao hotel do 60º andar.');
    expect(t.gateway.requests[0]!.userText).toContain('EXATAMENTE 3 partes.');
  });

  it('POST /api/sessions/:id/narrative/decompose com include_recent_context: false (re-fatiar) omite contexto recente', async () => {
    t.gateway.queue(
      JSON.stringify({
        shared_context: 'Vitórias em 1 golpe.',
        parts: [
          { title: 'Dia 1 e 2', prompt: 'Lutas iniciais.' },
          { title: 'Dia 3', prompt: 'Luta final.' },
        ],
      }),
    );
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/decompose`,
      payload: {
        player_instruction: 'Narre três dias de lutas.',
        guidance: 'Junte os dias 1 e 2.',
        include_recent_context: false,
      },
    });
    expect(res.statusCode).toBe(200);
    const sent = t.gateway.requests[0]!.userText;
    expect(sent).not.toContain('# TRECHO RECENTE DA HISTÓRIA');
    expect(sent).not.toContain('Os três chegaram ao hotel do 60º andar.');
    expect(sent).toContain('Narre três dias de lutas.');
    expect(sent).toContain('Junte os dias 1 e 2.');
  });

  it('POST /api/sessions/:id/narrative/next em modo composto grava 1 página concatenada com prompt original e cache ativo no lote', async () => {
    // Mesmo com narrator_cache desligado (padrão), o lote composto liga o cache automaticamente para 0.05x nas partes 2..N.
    t.gateway.queue(narratorJson('Prosa da Parte 1.', { activate: true, npc_name: 'Ignorado no meio' }));
    t.gateway.queue(narratorJson('Prosa da Parte 2.'));
    t.gateway.queue(narratorJson('Prosa da Parte 3.', { activate: true, npc_name: 'Zushi' }));

    const res = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/next`,
      payload: {
        player_instruction: 'Prompt original gigantesco completo.',
        composed_shared_context: 'Sem ring out.',
        composed_parts: ['Sub-prompt 1', 'Sub-prompt 2', 'Sub-prompt 3'],
      },
    });
    expect(res.statusCode).toBe(200);
    const events = parseSse(res.body);
    const statuses = events.filter((e) => e.event === 'status').map((e) => (e.data as { message: string }).message);
    expect(statuses).toEqual(['Narrando parte 1 de 3…', 'Narrando parte 2 de 3…', 'Narrando parte 3 de 3…']);

    // Todas as 3 chamadas do lote têm disableCache: false e shared_context vem antes das partes já narradas
    expect(t.gateway.requests).toHaveLength(3);
    expect(t.gateway.requests.every((r) => r.disableCache === false)).toBe(true);
    const req2 = t.gateway.requests[1]!.userText;
    expect(req2.indexOf('Sem ring out.')).toBeLessThan(req2.indexOf('# PARTES JÁ NARRADAS DESTA PÁGINA COMPOSTA'));
    expect(req2).toContain('Prosa da Parte 1.');
    expect(t.gateway.requests[2]!.userText).toContain('Prosa da Parte 2.');

    // Grava 1 única página com o texto concatenado e o prompt original intacto
    const pages = t.repos.pages.listActive(sessionId);
    expect(pages).toHaveLength(2);
    expect(pages[1]!.player_instruction).toBe('Prompt original gigantesco completo.');
    expect(pages[1]!.generated_text).toBe('Prosa da Parte 1.\n\nProsa da Parte 2.\n\nProsa da Parte 3.');

    // Só o dialogue_trigger da última parte é ativado (Zushi, não o da parte 1)
    const activeDlg = t.repos.dialogues.getActive(sessionId);
    expect(activeDlg?.npc_name).toBe('Zushi');
  });

  it('é atômico: falha na Parte 2 de 2 não grava página incompleta', async () => {
    t.gateway.queue(narratorJson('Prosa da Parte 1.'));
    t.gateway.queue('json quebrado na parte 2');

    const res = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/next`,
      payload: {
        player_instruction: 'Prompt original.',
        composed_parts: ['Sub 1', 'Sub 2'],
      },
    });
    expect(res.statusCode).toBe(200);
    const events = parseSse(res.body);
    expect(events.some((e) => e.event === 'error')).toBe(true);
    expect(events.some((e) => e.event === 'page')).toBe(false);
    expect(t.repos.pages.listActive(sessionId)).toHaveLength(1);
  });

  it('POST /api/narrative/pages/:id/regenerate aceita composed_parts e substitui a página atomicamente', async () => {
    const p2 = t.repos.pages.append(sessionId, {
      player_instruction: 'Prompt antigo',
      generated_text: 'Texto antigo resumido.',
    });
    t.gateway.queue(narratorJson('Nova parte A.'));
    t.gateway.queue(narratorJson('Nova parte B.'));

    const res = await t.app.inject({
      method: 'POST',
      url: `/api/narrative/pages/${p2.id}/regenerate`,
      payload: {
        player_instruction: 'Prompt longo revisado.',
        composed_shared_context: 'Clima de tempestade durante toda a sequência.',
        composed_parts: ['Parte A', 'Parte B'],
        composed_part_titles: ['Início da tempestade', 'Clímax no pátio'],
      },
    });
    expect(res.statusCode).toBe(200);
    const updated = t.repos.pages.get(p2.id)!;
    expect(updated.player_instruction).toBe('Prompt longo revisado.');
    expect(updated.generated_text).toBe('Nova parte A.\n\nNova parte B.');
    expect(updated.shared_context).toBe('Clima de tempestade durante toda a sequência.');
    expect(updated.parts_count).toBe(2);

    const partsRes = await t.app.inject({ method: 'GET', url: `/api/narrative/pages/${p2.id}/parts` });
    expect(partsRes.statusCode).toBe(200);
    expect(partsRes.json().shared_context).toBe('Clima de tempestade durante toda a sequência.');
    expect(partsRes.json().parts.map((p: { title: string; prompt: string; generated_text: string }) => ({
      title: p.title,
      prompt: p.prompt,
      generated_text: p.generated_text,
    }))).toEqual([
      { title: 'Início da tempestade', prompt: 'Parte A', generated_text: 'Nova parte A.' },
      { title: 'Clímax no pátio', prompt: 'Parte B', generated_text: 'Nova parte B.' },
    ]);
  });

  it('PUT /api/narrative/pages/:id/parts edita sub-parte diretamente, reconstrói generated_text e preserva páginas posteriores', async () => {
    t.gateway.queue(narratorJson('Parte 1 original.'));
    t.gateway.queue(narratorJson('Parte 2 original.'));
    await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/next`,
      payload: {
        player_instruction: 'Prompt longo.',
        composed_shared_context: 'Contexto X.',
        composed_parts: ['Sub 1', 'Sub 2'],
        composed_part_titles: ['Abertura', 'Fechamento'],
      },
    });
    const composedPage = t.repos.pages.listActive(sessionId)[1]!;
    const laterPage = t.repos.pages.append(sessionId, {
      player_instruction: 'Depois',
      generated_text: 'Página posterior intacta.',
    });

    const parts = t.repos.pages.listParts(composedPage.id);
    expect(parts).toHaveLength(2);
    const longEdited = 'Texto longo editado na sub-parte 2. '.repeat(700); // > 20.000 caracteres

    const editRes = await t.app.inject({
      method: 'PUT',
      url: `/api/narrative/pages/${composedPage.id}/parts`,
      payload: { parts: [{ id: parts[1]!.id, generated_text: longEdited }] },
    });
    expect(editRes.statusCode).toBe(200);
    expect(editRes.json().page.generated_text).toBe(`Parte 1 original.\n\n${longEdited.trim()}`);
    expect(t.repos.pages.get(laterPage.id)!.generated_text).toBe('Página posterior intacta.');
  });

  it('regeneração em cascata (start_part_index: 2) preserva Parte 1, re-gera 2..3, descarta páginas posteriores e é atômica', async () => {
    t.gateway.queue(narratorJson('Texto P1.'));
    t.gateway.queue(narratorJson('Texto P2 antigo.'));
    t.gateway.queue(narratorJson('Texto P3 antigo.'));
    await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/next`,
      payload: {
        player_instruction: 'Prompt de 3 partes.',
        composed_shared_context: 'Contexto fixo.',
        composed_parts: ['Sub 1', 'Sub 2', 'Sub 3'],
        composed_part_titles: ['P1', 'P2', 'P3'],
      },
    });
    const composedPage = t.repos.pages.listActive(sessionId)[1]!;
    t.repos.pages.append(sessionId, { player_instruction: 'Pág 3', generated_text: 'Será descartada.' });
    t.gateway.requests.length = 0;

    // Sem confirm_truncate -> 409
    const blocked = await t.app.inject({
      method: 'POST',
      url: `/api/narrative/pages/${composedPage.id}/regenerate`,
      payload: {
        player_instruction: 'Prompt de 3 partes.',
        composed_shared_context: 'Contexto fixo.',
        composed_parts: ['Sub 1', 'Sub 2 editado', 'Sub 3'],
        start_part_index: 2,
      },
    });
    expect(blocked.statusCode).toBe(409);

    // Falha na Parte 3 -> nada muda (atomicidade)
    t.gateway.queue(narratorJson('Texto P2 novo.'));
    t.gateway.queue('json quebrado');
    const failed = await t.app.inject({
      method: 'POST',
      url: `/api/narrative/pages/${composedPage.id}/regenerate`,
      payload: {
        player_instruction: 'Prompt de 3 partes.',
        confirm_truncate: true,
        composed_shared_context: 'Contexto fixo.',
        composed_parts: ['Sub 1', 'Sub 2 editado', 'Sub 3'],
        start_part_index: 2,
      },
    });
    expect(parseSse(failed.body).some((e) => e.event === 'error')).toBe(true);
    expect(t.repos.pages.listActive(sessionId)).toHaveLength(3); // página posterior preservada
    expect(t.repos.pages.listParts(composedPage.id)[1]!.generated_text).toBe('Texto P2 antigo.');

    // Cascata bem-sucedida a partir da Parte 2 -> apenas 2 chamadas de IA (Partes 2 e 3)
    t.gateway.requests.length = 0;
    t.gateway.queue(narratorJson('Texto P2 novo.'));
    t.gateway.queue(narratorJson('Texto P3 novo.'));
    const ok = await t.app.inject({
      method: 'POST',
      url: `/api/narrative/pages/${composedPage.id}/regenerate`,
      payload: {
        player_instruction: 'Prompt de 3 partes.',
        confirm_truncate: true,
        composed_shared_context: 'Contexto fixo.',
        composed_parts: ['Sub 1', 'Sub 2 editado', 'Sub 3'],
        composed_part_titles: ['P1', 'P2', 'P3'],
        start_part_index: 2,
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(t.gateway.requests).toHaveLength(2);
    expect(t.gateway.requests[0]!.userText).toContain('Texto P1.');
    expect(t.gateway.requests[0]!.userText).toContain('Sub 2 editado');
    expect(t.gateway.requests[1]!.userText).toContain('Texto P2 novo.');

    expect(t.repos.pages.listActive(sessionId)).toHaveLength(2); // página posterior descartada
    expect(t.repos.pages.get(composedPage.id)!.generated_text).toBe('Texto P1.\n\nTexto P2 novo.\n\nTexto P3 novo.');
    expect(t.repos.pages.listParts(composedPage.id).map((p) => p.generated_text)).toEqual([
      'Texto P1.',
      'Texto P2 novo.',
      'Texto P3 novo.',
    ]);

    // Remoção pura da Parte 3 (start_part_index = 3 com 2 partes) -> 0 chamadas de IA
    t.gateway.requests.length = 0;
    const trunc = await t.app.inject({
      method: 'POST',
      url: `/api/narrative/pages/${composedPage.id}/regenerate`,
      payload: {
        player_instruction: 'Prompt de 3 partes.',
        composed_shared_context: 'Contexto fixo.',
        composed_parts: ['Sub 1', 'Sub 2 editado'],
        start_part_index: 3,
      },
    });
    expect(trunc.statusCode).toBe(200);
    expect(t.gateway.requests).toHaveLength(0);
    expect(t.repos.pages.get(composedPage.id)!.parts_count).toBe(2);
    expect(t.repos.pages.get(composedPage.id)!.generated_text).toBe('Texto P1.\n\nTexto P2 novo.');

    // Re-gerar como página normal (sem composed_parts) limpa as sub-partes
    t.gateway.queue(narratorJson('Página simples única.'));
    await t.app.inject({
      method: 'POST',
      url: `/api/narrative/pages/${composedPage.id}/regenerate`,
      payload: { player_instruction: 'Reescreva tudo junto.' },
    });
    const plain = t.repos.pages.get(composedPage.id)!;
    expect(plain.parts_count).toBe(0);
    expect(plain.shared_context).toBe('');
    expect(t.repos.pages.listParts(composedPage.id)).toHaveLength(0);
  });
});
