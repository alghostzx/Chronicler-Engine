import { beforeEach, describe, expect, it } from 'vitest';
import { isTextGenerationModel, pickEffectiveModel } from '../src/ai/models.js';
import { FAKE_KEY, makeApp, mockGateway, SAMPLE_MODELS, type TestApp } from './helpers.js';

let t: TestApp;

beforeEach(async () => {
  t = await makeApp();
});

describe('settings', () => {
  it('informa que não há chave e o modelo padrão', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/settings' });
    expect(res.json()).toMatchObject({
      api_key_configured: false,
      default_model: 'gemini-4-helium',
      narrator_thinking_level: 'low',
    });
    expect(res.json().default_system_rules).toEqual(expect.any(String));
    expect(res.json().default_system_rules.length).toBeGreaterThan(50);
  });

  it('valida e grava a chave sem nunca devolvê-la', async () => {
    const res = await t.app.inject({ method: 'POST', url: '/api/settings/key', payload: { api_key: FAKE_KEY } });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(FAKE_KEY);
    const settings = await t.app.inject({ method: 'GET', url: '/api/settings' });
    expect(settings.json().api_key_configured).toBe(true);
    expect(settings.body).not.toContain(FAKE_KEY);
  });

  it('rejeita chave que falha na validação e não a grava', async () => {
    const bad = await makeApp(
      mockGateway({
        listModels: async () => {
          throw new Error('API key not valid');
        },
      }),
    );
    const res = await bad.app.inject({ method: 'POST', url: '/api/settings/key', payload: { api_key: FAKE_KEY } });
    expect(res.statusCode).toBe(400);
    expect(bad.repos.settings.get('gemini_api_key')).toBeUndefined();
  });

  it('remove a chave', async () => {
    await t.app.inject({ method: 'POST', url: '/api/settings/key', payload: { api_key: FAKE_KEY } });
    await t.app.inject({ method: 'DELETE', url: '/api/settings/key' });
    const settings = await t.app.inject({ method: 'GET', url: '/api/settings' });
    expect(settings.json().api_key_configured).toBe(false);
  });

  it('altera o modelo padrão', async () => {
    await t.app.inject({ method: 'PUT', url: '/api/settings/model', payload: { default_model: 'gemini-4-carbon' } });
    const settings = await t.app.inject({ method: 'GET', url: '/api/settings' });
    expect(settings.json().default_model).toBe('gemini-4-carbon');
  });

  it('narrator_thinking_level começa em low, valida enum e persiste via PUT /api/settings/thinking-level', async () => {
    const initial = (await t.app.inject({ method: 'GET', url: '/api/settings' })).json();
    expect(initial.narrator_thinking_level).toBe('low');

    for (const lvl of ['minimal', 'medium', 'high', 'low'] as const) {
      const res = await t.app.inject({
        method: 'PUT',
        url: '/api/settings/thinking-level',
        payload: { narrator_thinking_level: lvl },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ narrator_thinking_level: lvl });
      expect((await t.app.inject({ method: 'GET', url: '/api/settings' })).json().narrator_thinking_level).toBe(lvl);
    }

    const invalid = await t.app.inject({
      method: 'PUT',
      url: '/api/settings/thinking-level',
      payload: { narrator_thinking_level: 'xhigh' },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it('narrator_cache começa desligado (false) e alterna via PUT /api/settings/narrator-cache', async () => {
    const initial = (await t.app.inject({ method: 'GET', url: '/api/settings' })).json();
    expect(initial.narrator_cache).toBe(false);

    const on = await t.app.inject({ method: 'PUT', url: '/api/settings/narrator-cache', payload: { narrator_cache: true } });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toEqual({ narrator_cache: true });
    expect((await t.app.inject({ method: 'GET', url: '/api/settings' })).json().narrator_cache).toBe(true);

    const off = await t.app.inject({ method: 'PUT', url: '/api/settings/narrator-cache', payload: { narrator_cache: false } });
    expect(off.statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: '/api/settings' })).json().narrator_cache).toBe(false);
  });

  it('hp_alert_percent começa em 20, valida 0..80 e persiste via PUT /api/settings/hp-alert', async () => {
    const initial = (await t.app.inject({ method: 'GET', url: '/api/settings' })).json();
    expect(initial.hp_alert_percent).toBe(20);

    const set35 = await t.app.inject({ method: 'PUT', url: '/api/settings/hp-alert', payload: { hp_alert_percent: 35 } });
    expect(set35.statusCode).toBe(200);
    expect(set35.json()).toEqual({ hp_alert_percent: 35 });
    expect((await t.app.inject({ method: 'GET', url: '/api/settings' })).json().hp_alert_percent).toBe(35);

    const setZero = await t.app.inject({ method: 'PUT', url: '/api/settings/hp-alert', payload: { hp_alert_percent: 0 } });
    expect(setZero.statusCode).toBe(200);
    expect(setZero.json()).toEqual({ hp_alert_percent: 0 });

    const invalid = await t.app.inject({ method: 'PUT', url: '/api/settings/hp-alert', payload: { hp_alert_percent: 90 } });
    expect(invalid.statusCode).toBe(400);
  });
});

describe('modelos', () => {
  it('sem chave devolve lista vazia e available=false', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/models' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ models: [], available: false, default_model: 'gemini-4-helium' });
  });

  it('lista só modelos de texto Gemini 4 e aplica fallback para Helium', async () => {
    await t.app.inject({ method: 'POST', url: '/api/settings/key', payload: { api_key: FAKE_KEY } });
    const res = await t.app.inject({ method: 'GET', url: '/api/models' });
    const body = res.json();
    expect(body.models.map((m: { id: string }) => m.id)).toEqual([
      'gemini-4-carbon',
      'gemini-4-helium',
      'gemini-4-hydrogen',
    ]);
    expect(body.available).toBe(true);
    expect(body.default_model).toBe('gemini-4-helium');
    expect(body.effective_default_model).toBe('gemini-4-helium');
  });

  it('mantém o padrão configurado quando ele está disponível', async () => {
    await t.app.inject({ method: 'POST', url: '/api/settings/key', payload: { api_key: FAKE_KEY } });
    await t.app.inject({ method: 'PUT', url: '/api/settings/model', payload: { default_model: 'gemini-4-carbon' } });
    const res = await t.app.inject({ method: 'GET', url: '/api/models' });
    expect(res.json().effective_default_model).toBe('gemini-4-carbon');
  });
});

describe('pickEffectiveModel', () => {
  it('prefere Helium → Hydrogen e cai para o primeiro disponível', () => {
    expect(pickEffectiveModel('x', SAMPLE_MODELS)).toBe('gemini-4-helium');
    expect(
      pickEffectiveModel('x', [
        { id: 'gemini-4-carbon', displayName: 'Carbon' },
        { id: 'gemini-4-hydrogen', displayName: 'Hydrogen' },
      ]),
    ).toBe('gemini-4-hydrogen');
    expect(pickEffectiveModel('x', [{ id: 'gemini-4-carbon', displayName: 'Carbon' }])).toBe('gemini-4-carbon');
    expect(pickEffectiveModel('x', [])).toBe('x');
  });
});

describe('isTextGenerationModel', () => {
  const is = (id: string) => isTextGenerationModel({ id, displayName: id });

  it('aceita apenas modelos de texto da família Gemini 4 e rejeita legados, imagem, áudio e agentes', () => {
    for (const id of ['gemini-4-helium', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-helium']) {
      expect(is(id), id).toBe(true);
    }
    for (const id of [
      'gemini-3.8-flash',
      'gemini-2.5-pro',
      'gemini-2.5-flash-image',
      'gemini-3.8-flash-tts',
      'gemini-4-image',
      'lyria-3.5',
      'gemini-3.5-transcribe',
      'gemini-omni-1.1-flash',
      'deep-research-preview-04-2026',
      'antigravity-preview-latest',
      'nano-banana-pro-preview',
      'gemini-robotics-er-2-preview',
    ]) {
      expect(is(id), id).toBe(false);
    }
  });
});

