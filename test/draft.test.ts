import { beforeEach, describe, expect, it } from 'vitest';
import { makeApp, narratorJson, withKey, type TestApp } from './helpers.js';

let t: TestApp;

beforeEach(async () => {
  t = withKey(await makeApp());
});

const createSession = async () => {
  const res = await t.app.inject({ method: 'POST', url: '/api/sessions', payload: { title: 'Crônica com Rascunho' } });
  return res.json().session as { id: string; draft_prompt: string; updated_at: string };
};

describe('autosave do rascunho de página nova', () => {
  it('inicia com draft_prompt vazio, salva via PUT /draft e retorna em GET /sessions/:id', async () => {
    const s = await createSession();
    expect(s.draft_prompt).toBe('');

    const put = await t.app.inject({
      method: 'PUT',
      url: `/api/sessions/${s.id}/draft`,
      payload: { draft_prompt: 'Abro a porta pesada da biblioteca e chamo por Elena.' },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({
      draft_prompt: 'Abro a porta pesada da biblioteca e chamo por Elena.',
    });
    expect(typeof put.json().draft_updated_at).toBe('number');

    const detail = (await t.app.inject({ method: 'GET', url: `/api/sessions/${s.id}` })).json();
    expect(detail.session.draft_prompt).toBe('Abro a porta pesada da biblioteca e chamo por Elena.');

    // Limpar explicitamente salvando string vazia
    const clear = await t.app.inject({
      method: 'PUT',
      url: `/api/sessions/${s.id}/draft`,
      payload: { draft_prompt: '' },
    });
    expect(clear.statusCode).toBe(200);
    expect(clear.json()).toMatchObject({ draft_prompt: '' });
  });

  it('valida tamanho máximo (20000), corpo e sessão inexistente', async () => {
    const s = await createSession();

    const tooLong = await t.app.inject({
      method: 'PUT',
      url: `/api/sessions/${s.id}/draft`,
      payload: { draft_prompt: 'x'.repeat(20_001) },
    });
    expect(tooLong.statusCode).toBe(400);

    const missingField = await t.app.inject({
      method: 'PUT',
      url: `/api/sessions/${s.id}/draft`,
      payload: {},
    });
    expect(missingField.statusCode).toBe(400);

    const notFound = await t.app.inject({
      method: 'PUT',
      url: '/api/sessions/00000000-0000-7000-8000-000000000000/draft',
      payload: { draft_prompt: 'oi' },
    });
    expect(notFound.statusCode).toBe(404);
  });

  it('zera draft_prompt automaticamente quando uma página nova é gerada com sucesso', async () => {
    const s = await createSession();
    await t.app.inject({
      method: 'PUT',
      url: `/api/sessions/${s.id}/draft`,
      payload: { draft_prompt: 'Sigo o corredor escuro.' },
    });

    t.gateway.queue(narratorJson('O corredor se abre em um salão silencioso.'));
    const next = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${s.id}/narrative/next`,
      payload: { player_instruction: 'Sigo o corredor escuro.' },
    });
    expect(next.statusCode).toBe(200);

    const detail = (await t.app.inject({ method: 'GET', url: `/api/sessions/${s.id}` })).json();
    expect(detail.pages).toHaveLength(1);
    expect(detail.session.draft_prompt).toBe('');
  });

  it('preserva draft_prompt se a geração da nova página falhar', async () => {
    const s = await createSession();
    await t.app.inject({
      method: 'PUT',
      url: `/api/sessions/${s.id}/draft`,
      payload: { draft_prompt: 'Texto trabalhoso que não pode sumir.' },
    });

    // Sem resposta enfileirada no mockGateway → simula falha na chamada da IA
    const next = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${s.id}/narrative/next`,
      payload: { player_instruction: 'Texto trabalhoso que não pode sumir.' },
    });
    expect(next.statusCode).toBe(200); // SSE envia evento `error`
    expect(next.body).toContain('event: error');

    const detail = (await t.app.inject({ method: 'GET', url: `/api/sessions/${s.id}` })).json();
    expect(detail.pages).toHaveLength(0);
    expect(detail.session.draft_prompt).toBe('Texto trabalhoso que não pode sumir.');
  });
});
