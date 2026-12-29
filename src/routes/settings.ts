import type { FastifyInstance } from 'fastify';
import { API_KEY_SETTING, type NarratorThinkingLevel } from '../ai/gateway.js';
import { DEFAULT_MODEL_SETTING, pickEffectiveModel } from '../ai/models.js';
import { HttpError, type AppContext } from '../context.js';
import { DEFAULT_SYSTEM_RULES } from '../prompts/narrator.js';

export const NARRATOR_CACHE_SETTING = 'narrator_cache';
export const NARRATOR_THINKING_LEVEL_SETTING = 'narrator_thinking_level';
export const DEFAULT_NARRATOR_THINKING_LEVEL: NarratorThinkingLevel = 'low';
export const NARRATOR_THINKING_LEVELS: readonly NarratorThinkingLevel[] = ['minimal', 'low', 'medium', 'high'];
export const HP_ALERT_PERCENT_SETTING = 'hp_alert_percent';
export const DEFAULT_HP_ALERT_PERCENT = 20;

export function isNarratorCacheEnabled(getSetting: (key: string) => string | undefined): boolean {
  return getSetting(NARRATOR_CACHE_SETTING) === '1';
}

export function getNarratorThinkingLevel(getSetting: (key: string) => string | undefined): NarratorThinkingLevel {
  const raw = getSetting(NARRATOR_THINKING_LEVEL_SETTING);
  if (raw && (NARRATOR_THINKING_LEVELS as readonly string[]).includes(raw)) {
    return raw as NarratorThinkingLevel;
  }
  return DEFAULT_NARRATOR_THINKING_LEVEL;
}

export function getHpAlertPercent(getSetting: (key: string) => string | undefined): number {
  const raw = getSetting(HP_ALERT_PERCENT_SETTING);
  if (raw === undefined) return DEFAULT_HP_ALERT_PERCENT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 80) return DEFAULT_HP_ALERT_PERCENT;
  return n;
}

export function registerSettingsRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { repos, models } = ctx;

  app.get('/api/settings', async () => ({
    api_key_configured: repos.settings.get(API_KEY_SETTING) !== undefined,
    default_model: models.configuredDefault(),
    default_system_rules: DEFAULT_SYSTEM_RULES,
    narrator_cache: isNarratorCacheEnabled((k) => repos.settings.get(k)),
    narrator_thinking_level: getNarratorThinkingLevel((k) => repos.settings.get(k)),
    hp_alert_percent: getHpAlertPercent((k) => repos.settings.get(k)),
  }));

  app.post<{ Body: { api_key: string } }>(
    '/api/settings/key',
    {
      schema: {
        body: {
          type: 'object',
          required: ['api_key'],
          additionalProperties: false,
          properties: { api_key: { type: 'string', minLength: 10, maxLength: 512 } },
        },
      },
    },
    async (req) => {
      const key = req.body.api_key.trim();
      try {
        // Valida a chave antes de gravar: se a listagem falhar, a chave é rejeitada.
        await ctx.gatewayFactory(key).listModels();
      } catch (err) {
        req.log.warn({ err }, 'Falha ao validar a chave da API Gemini');
        throw new HttpError(400, 'Não foi possível validar a chave da API Gemini. Verifique a chave e a conexão.');
      }
      repos.settings.set(API_KEY_SETTING, key);
      models.invalidate();
      return { api_key_configured: true };
    },
  );

  app.delete('/api/settings/key', async () => {
    repos.settings.delete(API_KEY_SETTING);
    models.invalidate();
    return { api_key_configured: false };
  });

  app.put<{ Body: { default_model: string } }>(
    '/api/settings/model',
    {
      schema: {
        body: {
          type: 'object',
          required: ['default_model'],
          additionalProperties: false,
          properties: { default_model: { type: 'string', minLength: 1, maxLength: 200 } },
        },
      },
    },
    async (req) => {
      repos.settings.set(DEFAULT_MODEL_SETTING, req.body.default_model);
      return { default_model: req.body.default_model };
    },
  );

  app.put<{ Body: { narrator_cache: boolean } }>(
    '/api/settings/narrator-cache',
    {
      schema: {
        body: {
          type: 'object',
          required: ['narrator_cache'],
          additionalProperties: false,
          properties: { narrator_cache: { type: 'boolean' } },
        },
      },
    },
    async (req) => {
      repos.settings.set(NARRATOR_CACHE_SETTING, req.body.narrator_cache ? '1' : '0');
      return { narrator_cache: req.body.narrator_cache };
    },
  );

  app.put<{ Body: { narrator_thinking_level: NarratorThinkingLevel } }>(
    '/api/settings/thinking-level',
    {
      schema: {
        body: {
          type: 'object',
          required: ['narrator_thinking_level'],
          additionalProperties: false,
          properties: {
            narrator_thinking_level: { type: 'string', enum: NARRATOR_THINKING_LEVELS },
          },
        },
      },
    },
    async (req) => {
      repos.settings.set(NARRATOR_THINKING_LEVEL_SETTING, req.body.narrator_thinking_level);
      return { narrator_thinking_level: req.body.narrator_thinking_level };
    },
  );

  app.put<{ Body: { hp_alert_percent: number } }>(
    '/api/settings/hp-alert',
    {
      schema: {
        body: {
          type: 'object',
          required: ['hp_alert_percent'],
          additionalProperties: false,
          properties: { hp_alert_percent: { type: 'integer', minimum: 0, maximum: 80 } },
        },
      },
    },
    async (req) => {
      repos.settings.set(HP_ALERT_PERCENT_SETTING, String(req.body.hp_alert_percent));
      return { hp_alert_percent: req.body.hp_alert_percent };
    },
  );

  /**
   * Modelos de texto disponíveis na API do Gemini. Sem chave configurada, devolve lista vazia
   * apenas com o padrão configurado, para a UI poder renderizar o seletor.
   */
  app.get<{ Querystring: { refresh?: boolean } }>(
    '/api/models',
    { schema: { querystring: { type: 'object', properties: { refresh: { type: 'boolean' } } } } },
    async (req) => {
      const configured = models.configuredDefault();
      if (repos.settings.get(API_KEY_SETTING) === undefined) {
        try {
          ctx.gatewayProvider();
        } catch {
          return { models: [], default_model: configured, effective_default_model: configured, available: false };
        }
      }
      try {
        const list = await models.list(req.query.refresh === true);
        return {
          models: list,
          default_model: configured,
          effective_default_model: pickEffectiveModel(configured, list),
          available: true,
        };
      } catch (err) {
        req.log.warn({ err }, 'Falha ao listar modelos do Gemini');
        throw new HttpError(502, 'Não foi possível obter a lista de modelos do Gemini.');
      }
    },
  );
}
