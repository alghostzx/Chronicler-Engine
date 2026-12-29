import type { SettingsRepository } from '../db/repositories/settings.js';
import type { Session } from '../db/types.js';
import type { GatewayProvider, ModelInfo } from './gateway.js';

export const DEFAULT_MODEL = 'gemini-4-helium';
export const DEFAULT_MODEL_SETTING = 'default_model';

/** Modelos que suportam generateContent mas não geram texto narrativo. */
const NON_TEXT_PATTERN =
  /(image|tts|audio|imagen|veo|embed|live|aqa|robotics|computer-use|banana|lyria|transcribe|omni|deep-research|antigravity)/i;

/** Apenas modelos de texto da família Gemini 4 (exclui legados Gemini 1.x/2.x/3.x). */
const GEMINI_4_TEXT_PATTERN = /^(gemini-4|gemini-(helium|hydrogen|carbon|neon|argon))/i;

export function isTextGenerationModel(model: ModelInfo): boolean {
  return GEMINI_4_TEXT_PATTERN.test(model.id) && !NON_TEXT_PATTERN.test(model.id);
}

/**
 * Escolhe o modelo padrão efetivo: o configurado, se disponível; senão Helium → Hydrogen →
 * primeiro modelo Gemini 4 da lista.
 */
export function pickEffectiveModel(configured: string, available: ModelInfo[]): string {
  if (available.length === 0 || available.some((m) => m.id === configured)) return configured;
  return (
    available.find((m) => /helium/i.test(m.id)) ??
    available.find((m) => /hydrogen/i.test(m.id)) ??
    available[0]!
  ).id;
}

const CACHE_TTL_MS = 10 * 60 * 1000;

export class ModelService {
  private cache: { at: number; models: ModelInfo[] } | undefined;

  constructor(
    private readonly gatewayProvider: GatewayProvider,
    private readonly settings: SettingsRepository,
    private readonly now: () => number = Date.now,
  ) {}

  async list(refresh = false): Promise<ModelInfo[]> {
    if (!refresh && this.cache && this.now() - this.cache.at < CACHE_TTL_MS) {
      return this.cache.models;
    }
    const all = await this.gatewayProvider().listModels();
    const models = all.filter(isTextGenerationModel).sort((a, b) => a.id.localeCompare(b.id));
    this.cache = { at: this.now(), models };
    return models;
  }

  invalidate(): void {
    this.cache = undefined;
  }

  configuredDefault(): string {
    return this.settings.get(DEFAULT_MODEL_SETTING) ?? DEFAULT_MODEL;
  }

  /**
   * Modelo a usar numa sessão: o da sessão, ou o padrão global, ambos validados contra a
   * lista de disponíveis. Se a lista não puder ser obtida, usa o valor configurado.
   */
  async resolve(session: Pick<Session, 'model'>): Promise<string> {
    const wanted = session.model ?? this.configuredDefault();
    try {
      return pickEffectiveModel(wanted, await this.list());
    } catch {
      return wanted;
    }
  }
}
