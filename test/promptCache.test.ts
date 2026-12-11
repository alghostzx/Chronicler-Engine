import { beforeEach, describe, expect, it } from 'vitest';
import { brainJson, makeApp, narratorJson, withKey, type TestApp } from './helpers.js';

let t: TestApp;
let sessionId: string;

beforeEach(async () => {
  t = withKey(await makeApp());
  sessionId = t.repos.sessions.create({
    title: 'Teste Prompt Cache',
    system_rules: 'REGRAS',
    world_context: 'Mundo de Teste',
    model: 'gemini-4-flash',
  }).id;
});

describe('política de prompt caching (Gemini 4)', () => {
  it('Narrador desliga cache por padrão (disableCache=true) e liga quando narrator_cache=true', async () => {
    t.gateway.queue(narratorJson('Primeira cena.'));
    await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/next`,
      payload: { player_instruction: 'Começo a jornada.' },
    });
    expect(t.gateway.requests.at(-1)!.disableCache).toBe(true);

    await t.app.inject({
      method: 'PUT',
      url: '/api/settings/narrator-cache',
      payload: { narrator_cache: true },
    });

    t.gateway.queue(narratorJson('Segunda cena.'));
    await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/next`,
      payload: { player_instruction: 'Continuo andando.' },
    });
    expect(t.gateway.requests.at(-1)!.disableCache).toBe(false);
  });

  it('prepare-brains desliga cache com 1 NPC e mantém ligado com 2+ NPCs', async () => {
    // 1 NPC → single-turn → disableCache: true
    const d1 = t.repos.dialogues.create(sessionId, 'Elena', '');
    t.gateway.queue(brainJson('Você é Elena.'));
    const r1 = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${d1.id}/prepare-brains`,
      payload: { participants: [{ npc_name: 'Elena' }] },
    });
    expect(r1.statusCode).toBe(200);
    expect(t.gateway.requests.at(-1)!.disableCache).toBe(true);
    await t.app.inject({ method: 'POST', url: `/api/dialogue/${d1.id}/cancel` });

    // 2 NPCs → reuso do corpus entre NPCs → disableCache: false
    const d2 = t.repos.dialogues.create(sessionId, 'Elena e Guarda', '');
    t.gateway.queue(brainJson('Você é Elena.'), brainJson('Você é o Guarda.'));
    const r2 = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${d2.id}/prepare-brains`,
      payload: { participants: [{ npc_name: 'Elena' }, { npc_name: 'Guarda' }] },
    });
    expect(r2.statusCode).toBe(200);
    const lastTwo = t.gateway.requests.slice(-2);
    expect(lastTwo.map((c) => c.disableCache)).toEqual([false, false]);
  });

  it('generate-brain e edit-brain avulsos desligam cache; turnos de NPC e conclude mantêm cache ligado', async () => {
    const d = t.repos.dialogues.create(sessionId, 'Elena', 'Você é Elena.');

    // generate-brain avulso → disableCache: true
    t.gateway.queue(brainJson('Novo cérebro.'));
    const g = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${d.id}/participants/generate-brain`,
      payload: { npc_name: 'Guarda' },
    });
    expect(g.statusCode).toBe(200);
    expect(t.gateway.requests.at(-1)!.disableCache).toBe(true);

    // edit-brain avulso → disableCache: true
    t.gateway.queue(brainJson('Cérebro editado.'));
    const e = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${d.id}/participants/edit-brain`,
      payload: { npc_name: 'Elena', current_brain: 'Você é Elena.', hint: 'Mais desconfiada.' },
    });
    expect(e.statusCode).toBe(200);
    expect(t.gateway.requests.at(-1)!.disableCache).toBe(true);

    // turno de NPC → cache ON (disableCache undefined/false)
    t.gateway.queue(JSON.stringify({ reply: 'Olá, viajante.', end_conversation: false }));
    const m = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${d.id}/message`,
      payload: { message: 'Oi, Elena.' },
    });
    expect(m.statusCode).toBe(200);
    expect(t.gateway.requests.at(-1)!.disableCache).toBeFalsy();

    // conclude → cache ON (cobre retries de fidelidade a 0.05x)
    t.gateway.queue(narratorJson('— Oi, Elena.\n\n— Olá, viajante.'));
    const c = await t.app.inject({ method: 'POST', url: `/api/dialogue/${d.id}/conclude` });
    expect(c.statusCode).toBe(200);
    expect(t.gateway.requests.at(-1)!.disableCache).toBeFalsy();
  });
});
