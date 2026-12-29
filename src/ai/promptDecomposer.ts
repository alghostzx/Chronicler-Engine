import type { Page } from '../db/types.js';
import { buildCorpus } from './contextBuilder.js';
import type { GenerateRequest } from './gateway.js';

export interface DecomposedPart {
  title: string;
  prompt: string;
}

export interface DecomposeResult {
  shared_context: string;
  parts: DecomposedPart[];
}

export const DECOMPOSE_RECENT_CHAR_BUDGET = 20_000;
export const DECOMPOSE_MIN_PARTS = 2;
export const DECOMPOSE_MAX_PARTS = 10;

export const DECOMPOSER_SYSTEM_PROMPT = `Você é um editor narrativo que prepara prompts longos para um Narrador literário (LLM).
Sua tarefa é decompor o esboço narrativo do jogador em uma sequência ordenada de sub-prompts focados, para que cada parte seja narrada com profundidade e ritmo natural, sem que o Narrador resuma ou atropele cenas.

REGRAS RÍGIDAS:
1. Extraia para "shared_context" APENAS fatos, condições, estados de personagens, premissas de cenário ou restrições situacionais que se aplicam a mais de uma parte E que tenham sido declarados explicitamente no esboço digitado pelo jogador (ex.: limitações físicas temporárias, recursos disponíveis, período/local da sequência, condições específicas da cena).
   - NÃO inclua diretrizes de estilo, tom ou conduta do Narrador (ex.: "não saia do personagem", "abuse de diálogos", "seja detalhado", "mantenha o ritmo") — o Narrador já possui suas próprias regras gerais.
   - NÃO inclua informações extraídas ou derivadas do trecho recente da história (corpus anterior): "shared_context" deve conter SOMENTE o que veio do esboço do jogador.
   - Deixe "shared_context" vazio se não houver nenhum contexto recorrente no esboço.
2. Em "parts", divida a ação seguindo a ordem cronológica natural em entre 2 e 10 partes — ou EXATAMENTE na quantidade solicitada em "# QUANTIDADE DE PARTES", quando informada. Cada parte deve conter APENAS os acontecimentos, valores, transições e cenas daquele trecho, sem copiar e colar "shared_context" dentro de cada parte.
3. NÃO perca, NÃO omita e NÃO altere nenhum fato, número, nome próprio, detalhe ou condição do esboço original.
4. NÃO invente acontecimentos novos que não estejam no esboço original.
5. Em cada parte, indique brevemente o ponto exato de continuação e onde a parte deve encerrar, para que o Narrador não avance para a parte seguinte antes da hora.
6. Use o trecho recente da história apenas como referência de continuidade (nomes, local e situação atual) ao redigir os sub-prompts.
7. Responda EXCLUSIVAMENTE no JSON estruturado especificado.`;

export function buildDecomposeResponseSchema(targetParts?: number): Record<string, unknown> {
  const minItems = targetParts ?? DECOMPOSE_MIN_PARTS;
  const maxItems = targetParts ?? DECOMPOSE_MAX_PARTS;
  return {
    type: 'object',
    required: ['shared_context', 'parts'],
    propertyOrdering: ['shared_context', 'parts'],
    properties: {
      shared_context: {
        type: 'string',
        description:
          'Apenas contexto factual, condições ou premissas situacionais do esboço do jogador que se aplicam a mais de uma parte (sem regras de estilo e sem fatos do corpus anterior).',
      },
      parts: {
        type: 'array',
        minItems,
        maxItems,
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
  };
}

export const DECOMPOSE_RESPONSE_SCHEMA = buildDecomposeResponseSchema();

/**
 * Seleciona páginas recentes (da mais recente para a mais antiga) até o teto de `maxChars`,
 * sem nunca cortar uma página ao meio:
 * - Se a página inteira cabe no orçamento restante (`len <= remaining`), entra.
 * - Se estouraria o teto, entra inteira apenas se mais de 50% dela coubesse no restante
 *   (`remaining > len / 2`); caso contrário, fica de fora. Em ambos os casos o loop para.
 * Retorna as páginas selecionadas em ordem cronológica (`order_index` crescente).
 */
export function selectRecentPagesForDecompose<T extends Pick<Page, 'generated_text' | 'order_index'>>(
  recentPages: T[],
  maxChars = DECOMPOSE_RECENT_CHAR_BUDGET,
): T[] {
  if (maxChars <= 0 || recentPages.length === 0) return [];
  const ordered = [...recentPages].sort((a, b) => a.order_index - b.order_index);
  const picked: T[] = [];
  let used = 0;

  for (let i = ordered.length - 1; i >= 0; i--) {
    const page = ordered[i]!;
    const text = page.generated_text.trim();
    if (!text) continue;
    const len = text.length;
    const remaining = maxChars - used;
    if (remaining <= 0) break;

    if (len <= remaining) {
      picked.push(page);
      used += len;
    } else {
      if (remaining > len / 2) {
        picked.push(page);
      }
      break;
    }
  }

  return picked.reverse();
}

/**
 * Monta a chamada leve (`disableCache: true`) para o Planejador decompor um esboço longo em
 * `shared_context` + `parts` ordenadas, usando páginas recentes inteiras até o teto de 20.000 chars.
 */
export function buildDecomposeRequest(input: {
  model: string;
  recentPages: Pick<Page, 'generated_text' | 'order_index'>[];
  playerInstruction: string;
  guidance?: string;
  targetParts?: number;
}): GenerateRequest {
  const selected = selectRecentPagesForDecompose(input.recentPages);
  const recentCorpus = buildCorpus(selected);
  const sections: string[] = [];
  if (recentCorpus) {
    sections.push(`# TRECHO RECENTE DA HISTÓRIA (apenas referência de continuidade)\n${recentCorpus}`);
  }
  sections.push(`# ESBOÇO LONGO DO JOGADOR A DECOMPOR\n${input.playerInstruction.trim()}`);
  if (input.targetParts !== undefined) {
    sections.push(`# QUANTIDADE DE PARTES\nDivida o esboço em EXATAMENTE ${input.targetParts} partes.`);
  }
  const guidance = input.guidance?.trim();
  if (guidance) {
    sections.push(`# ORIENTAÇÃO DO AUTOR PARA A DIVISÃO\n${guidance}`);
  }
  return {
    model: input.model,
    systemInstruction: DECOMPOSER_SYSTEM_PROMPT,
    userText: sections.join('\n\n'),
    responseJsonSchema: buildDecomposeResponseSchema(input.targetParts),
    disableCache: true,
    thinkingLevel: 'minimal',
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
  const sharedContext = typeof obj.shared_context === 'string' ? obj.shared_context.trim() : '';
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
  if (parts.length < DECOMPOSE_MIN_PARTS) {
    throw new DecomposeResponseError('O modelo não conseguiu dividir o prompt em ao menos 2 partes válidas.');
  }
  return { shared_context: sharedContext, parts };
}

/**
 * Monta a instrução específica da Parte `partIndex` (1-based) de `totalParts` de uma página composta,
 * com orientações de continuidade, encerramento e proibição de Modo Diálogo nas partes intermediárias.
 * O `shared_context` entra antes das partes já geradas (via `buildComposedNarratorRequest`) para
 * maximizar o aproveitamento do prompt cache.
 */
export function buildComposedPartInstruction(input: {
  partPrompt: string;
  partIndex: number;
  totalParts: number;
}): string {
  const { partIndex, totalParts } = input;
  const isFirst = partIndex === 1;
  const isLast = partIndex === totalParts;

  const header = `[Parte ${partIndex} de ${totalParts} de uma mesma página composta]`;
  let guard: string;
  if (isFirst) {
    guard = `Você está narrando a primeira de ${totalParts} partes de uma única página composta. Encerre exatamente ao concluir os acontecimentos desta parte, sem avançar para as partes seguintes. NÃO ative o Modo Diálogo nesta parte intermediária (dialogue_trigger.activate deve ser obrigatoriamente false; o Modo Diálogo só é permitido na última parte).`;
  } else if (!isLast) {
    guard = `Você está narrando a Parte ${partIndex} de ${totalParts} de uma única página composta. Continue de forma fluida e imediata exatamente de onde a parte anterior em "# PARTES JÁ NARRADAS DESTA PÁGINA COMPOSTA" terminou, sem repetir cenas ou descrições já narradas. Encerre ao concluir os acontecimentos desta parte, sem avançar para as partes seguintes. NÃO ative o Modo Diálogo nesta parte intermediária (dialogue_trigger.activate deve ser obrigatoriamente false; o Modo Diálogo só é permitido na última parte).`;
  } else {
    guard = `Você está narrando a última parte (Parte ${totalParts} de ${totalParts}) de uma única página composta. Continue de forma fluida e imediata exatamente de onde a parte anterior em "# PARTES JÁ NARRADAS DESTA PÁGINA COMPOSTA" terminou, sem repetir cenas ou descrições já narradas, e conclua a cena normalmente.`;
  }

  return `${header}\n${input.partPrompt.trim()}\n\n${guard}`;
}
