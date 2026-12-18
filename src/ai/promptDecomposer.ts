import type { Page } from '../db/types.js';
import { buildCorpus } from './contextBuilder.js';
import type { GenerateRequest } from './gateway.js';

export interface DecomposedPart {
  title: string;
  prompt: string;
}

export interface DecomposeResult {
  shared_rules: string;
  parts: DecomposedPart[];
}

export const DECOMPOSE_MAX_RECENT_PAGES = 5;

export const DECOMPOSER_SYSTEM_PROMPT = `Você é um editor narrativo que prepara prompts longos para um Narrador literário (LLM).
Sua tarefa é decompor um pedido narrativo longo em uma sequência ordenada de sub-prompts focados, para que cada parte seja narrada com riqueza de detalhes, diálogos diretos e ritmo natural, sem que o Narrador resuma ou atropele cenas.

REGRAS RÍGIDAS:
1. Extraia para "shared_rules" TODAS as regras, restrições, estilos, diretrizes de tom/ritmo ou fatos recorrentes que valem para mais de uma parte (ex.: regras de combate, limitações físicas de personagens, exigência de abusar de diálogos diretos, o que pode ou não ser resumido). Deixe "shared_rules" vazio apenas se não houver nenhuma regra recorrente.
2. Em "parts", divida a ação em quantas partes forem necessárias (entre 2 e 10) seguindo a ordem cronológica natural. Cada parte deve conter APENAS os acontecimentos, valores, transições e cenas daquele trecho — sem copiar e colar "shared_rules" dentro de cada parte.
3. NÃO perca, NÃO omita e NÃO altere nenhum fato, número, nome próprio, detalhe ou condição do esboço original.
4. NÃO invente acontecimentos novos que não estejam no esboço original.
5. Em cada parte, indique brevemente o ponto exato de continuação e onde a parte deve encerrar, para que o Narrador não avance para a parte seguinte antes da hora.
6. Use o trecho recente da história apenas como referência de continuidade (nomes, local e situação atual).
7. Responda EXCLUSIVAMENTE no JSON estruturado especificado.`;

export const DECOMPOSE_RESPONSE_SCHEMA = {
  type: 'object',
  required: ['shared_rules', 'parts'],
  propertyOrdering: ['shared_rules', 'parts'],
  properties: {
    shared_rules: {
      type: 'string',
      description: 'Regras fixas, restrições e diretrizes de estilo que valem para toda a sequência.',
    },
    parts: {
      type: 'array',
      minItems: 2,
      maxItems: 10,
      items: {
        type: 'object',
        required: ['title', 'prompt'],
        propertyOrdering: ['title', 'prompt'],
        properties: {
          title: {
            type: 'string',
            description: 'Rótulo curto e descritivo da parte (ex.: Dia 1 — Blocos do 60º e 70º andares).',
          },
          prompt: {
            type: 'string',
            description: 'Sub-prompt focado apenas nos fatos, valores e cenas desta parte.',
          },
        },
      },
    },
  },
} as const;

/**
 * Monta a chamada leve (`disableCache: true`) para o Planejador decompor um esboço longo em
 * `shared_rules` + `parts` ordenadas, usando apenas as até 5 últimas páginas como prosa contínua.
 */
export function buildDecomposeRequest(input: {
  model: string;
  recentPages: Pick<Page, 'generated_text' | 'order_index'>[];
  playerInstruction: string;
  guidance?: string;
}): GenerateRequest {
  const ordered = [...input.recentPages]
    .sort((a, b) => a.order_index - b.order_index)
    .slice(-DECOMPOSE_MAX_RECENT_PAGES);
  const recentCorpus = buildCorpus(ordered);
  const sections: string[] = [];
  if (recentCorpus) {
    sections.push(`# TRECHO RECENTE DA HISTÓRIA (apenas referência de continuidade)\n${recentCorpus}`);
  }
  sections.push(`# ESBOÇO LONGO DO JOGADOR A DECOMPOR\n${input.playerInstruction.trim()}`);
  const guidance = input.guidance?.trim();
  if (guidance) {
    sections.push(`# ORIENTAÇÃO DO AUTOR PARA A DIVISÃO\n${guidance}`);
  }
  return {
    model: input.model,
    systemInstruction: DECOMPOSER_SYSTEM_PROMPT,
    userText: sections.join('\n\n'),
    responseJsonSchema: DECOMPOSE_RESPONSE_SCHEMA,
    disableCache: true,
  };
}

export class DecomposeResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DecomposeResponseError';
  }
}

/** Valida e normaliza a resposta JSON do Planejador. */
export function parseDecomposeResponse(raw: string): DecomposeResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DecomposeResponseError('O modelo não devolveu um JSON válido ao decompor o prompt.');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new DecomposeResponseError('A resposta de decomposição não é um objeto válido.');
  }
  const obj = parsed as Record<string, unknown>;
  const sharedRules = typeof obj.shared_rules === 'string' ? obj.shared_rules.trim() : '';
  const rawParts = Array.isArray(obj.parts) ? obj.parts : [];
  const parts: DecomposedPart[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const item = rawParts[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const prompt = typeof rec.prompt === 'string' ? rec.prompt.trim() : '';
    if (!prompt) continue;
    const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : `Parte ${parts.length + 1}`;
    parts.push({ title, prompt });
  }
  if (parts.length < 2) {
    throw new DecomposeResponseError('O modelo não conseguiu dividir o prompt em ao menos 2 partes válidas.');
  }
  return { shared_rules: sharedRules, parts };
}

/**
 * Monta a instrução efetiva enviada ao Narrador para a Parte `partIndex` (1-based) de `totalParts`
 * de uma página composta, embutindo `sharedRules` e as guardas de continuidade/encerramento.
 */
export function buildComposedPartInstruction(input: {
  partPrompt: string;
  sharedRules?: string;
  partIndex: number;
  totalParts: number;
}): string {
  const { partIndex, totalParts } = input;
  const isFirst = partIndex === 1;
  const isLast = partIndex === totalParts;
  const sections: string[] = [];

  const rules = input.sharedRules?.trim();
  if (rules) {
    const variationHint = isFirst
      ? ''
      : '\n(As partes anteriores desta página já constam no final do corpus acima: cumpra rigorosamente estas regras fixas, mas varie a forma narrativa das rotinas sem repetir descrições já feitas.)';
    sections.push(`# REGRAS FIXAS DESTA SEQUÊNCIA\n${rules}${variationHint}`);
  }

  const header = `[Parte ${partIndex} de ${totalParts} de uma mesma página composta]`;
  const guards: string[] = [];
  if (!isFirst) {
    guards.push('Continue de forma fluida e imediata de onde a parte anterior terminou no corpus acima.');
  }
  if (!isLast) {
    guards.push(
      'NÃO avance para os acontecimentos das partes seguintes e NÃO ative o Modo Diálogo (`dialogue_trigger.activate` deve ser `false` nesta parte intermediária).',
    );
  }
  sections.push(`${header}\n${input.partPrompt.trim()}${guards.length > 0 ? `\n\n${guards.join(' ')}` : ''}`);

  return sections.join('\n\n');
}
