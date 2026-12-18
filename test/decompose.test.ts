import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildComposedPartInstruction,
  buildDecomposeRequest,
  parseDecomposeResponse,
} from '../src/ai/promptDecomposer.js';
import { makeApp, mockGateway, narratorJson, parseSse, withKey, type TestApp } from './helpers.js';

describe('promptDecomposer (unit)', () => {
  it('envia até 5 páginas recentes como prosa contínua (sem números de página) e disableCache: true', () => {
    const pages = Array.from({ length: 7 }, (_, i) => ({
      order_index: i + 1,
      generated_text: `Texto da cena ${i + 1}.`,
    }));
    const req = buildDecomposeRequest({
      model: 'gemini-4-hydrogen',
      recentPages: pages,
      playerInstruction: 'Narre cinco dias na torre.',
      guidance: 'Junte os dias 1 e 2.',
    });
    expect(req.disableCache).toBe(true);
    expect(req.responseJsonSchema).toBeDefined();
    expect(req.userText).not.toContain('Texto da cena 1.');
    expect(req.userText).not.toContain('Texto da cena 2.');
    expect(req.userText).toContain('Texto da cena 3.');
    expect(req.userText).toContain('Texto da cena 7.');
    expect(req.userText).not.toMatch(/Página \d+/);
    expect(req.userText).toContain('Junte os dias 1 e 2.');
  });

  it('valida JSON retornado pelo Planejador', () => {
    const parsed = parseDecomposeResponse(
      JSON.stringify({
        shared_rules: '  Sem ring out.  ',
        parts: [
          { title: 'Dia 1', prompt: 'Lutas do dia 1.' },
          { title: 'Dia 2', prompt: 'Lutas do dia 2.' },
        ],
      }),
    );
    expect(parsed.shared_rules).toBe('Sem ring out.');
    expect(parsed.parts).toHaveLength(2);
    expect(() => parseDecomposeResponse('não é json')).toThrow(/JSON válido/);
    expect(() => parseDecomposeResponse(JSON.stringify({ shared_rules: '', parts: [{ title: 'Só 1', prompt: 'x' }] }))).toThrow(
      /ao menos 2 partes/,
    );
  });

  it('monta instrução composta embutindo shared_rules e guardas de continuidade/encerramento', () => {
    const p1 = buildComposedPartInstruction({
      partPrompt: 'Cena inicial.',
      sharedRules: 'Sem ring out.',
      partIndex: 1,
      totalParts: 3,
    });
    expect(p1).toContain('# REGRAS FIXAS DESTA SEQUÊNCIA\nSem ring out.');
    expect(p1).toContain('[Parte 1 de 3');
    expect(p1).toContain('dialogue_trigger.activate');

    const p2 = buildComposedPartInstruction({
      partPrompt: 'Cena do meio.',
      sharedRules: 'Sem ring out.',
      partIndex: 2,
      totalParts: 3,
    });
    expect(p2).toContain('varie a forma narrativa');
    expect(p2).toContain('Continue de forma fluida');

    const p3 = buildComposedPartInstruction({
      partPrompt: 'Cena final.',
      sharedRules: 'Sem ring out.',
      partIndex: 3,
      totalParts: 3,
    });
    expect(p3).toContain('[Parte 3 de 3');
    expect(p3).not.toContain('NÃO ative o Modo Diálogo');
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

  it('POST /api/sessions/:id/narrative/decompose retorna shared_rules e parts', async () => {
    t.gateway.queue(
      JSON.stringify({
        shared_rules: 'Vitórias em 1 golpe.',
        parts: [
          { title: 'Dia 1', prompt: 'Manhã e tarde do dia 1.' },
          { title: 'Dia 2', prompt: 'Manhã e tarde do dia 2.' },
        ],
      }),
    );
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/decompose`,
      payload: { player_instruction: 'Narre dois dias de lutas.' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      shared_rules: 'Vitórias em 1 golpe.',
      parts: [
        { title: 'Dia 1', prompt: 'Manhã e tarde do dia 1.' },
        { title: 'Dia 2', prompt: 'Manhã e tarde do dia 2.' },
      ],
    });
    expect(t.gateway.requests[0]!.disableCache).toBe(true);
    expect(t.gateway.requests[0]!.userText).toContain('Os três chegaram ao hotel do 60º andar.');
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
        composed_shared_rules: 'Sem ring out.',
        composed_parts: ['Sub-prompt 1', 'Sub-prompt 2', 'Sub-prompt 3'],
      },
    });
    expect(res.statusCode).toBe(200);
    const events = parseSse(res.body);
    const statuses = events.filter((e) => e.event === 'status').map((e) => (e.data as { message: string }).message);
    expect(statuses).toEqual(['Narrando parte 1 de 3…', 'Narrando parte 2 de 3…', 'Narrando parte 3 de 3…']);

    // Todas as 3 chamadas do lote têm disableCache: false e a parte 2/3 recebe a prosa já gerada no corpus
    expect(t.gateway.requests).toHaveLength(3);
    expect(t.gateway.requests.every((r) => r.disableCache === false)).toBe(true);
    expect(t.gateway.requests[1]!.userText).toContain('Prosa da Parte 1.');
    expect(t.gateway.requests[1]!.userText).toContain('Sem ring out.');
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
        composed_shared_rules: 'Abuse de diálogos.',
        composed_parts: ['Parte A', 'Parte B'],
      },
    });
    expect(res.statusCode).toBe(200);
    const updated = t.repos.pages.get(p2.id)!;
    expect(updated.player_instruction).toBe('Prompt longo revisado.');
    expect(updated.generated_text).toBe('Nova parte A.\n\nNova parte B.');
  });
});
