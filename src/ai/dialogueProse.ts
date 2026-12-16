import type { NarratorRequestParts } from './contextBuilder.js';
import { buildCorpus, buildStoryPrefix, type ArchiveSummaryRef } from './contextBuilder.js';
import type { Page, Session } from '../db/types.js';

/**
 * Diálogo narrado: o Narrador escreve a página em prosa em volta das falas, que ficam **literais**.
 * Este módulo tem a leitura da transcrição crua (`**Nome:** fala`), o pedido ao Narrador e a
 * verificação de fidelidade que decide se o texto devolvido pode ser gravado.
 */

/** Tentativas ao Narrador antes de desistir (encerrar grava a transcrição crua; narrar depois só avisa). */
export const MAX_NARRATION_ATTEMPTS = 3;

export interface DialogueLine {
  /** Quem fala (`**Nome:**`); null se o parágrafo não tem rótulo (texto editado à mão). */
  speaker: string | null;
  speech: string;
}

const LABEL = /^\*\*(.{1,80}?):\*\*\s*([\s\S]*)$/;

/**
 * Divide o conteúdo de um turno de diálogo em trechos de fala (fora de `{...}`) e ações físicas (dentro de `{...}`).
 */
export function extractSpeechSegments(text: string): string[] {
  const segments: string[] = [];
  const re = /\{([^{}]*)\}/g;
  let lastIndex = 0;
  let hasAction = false;
  for (const m of text.matchAll(re)) {
    hasAction = true;
    const before = text.slice(lastIndex, m.index).trim();
    if (before.length > 0) segments.push(before);
    lastIndex = (m.index ?? 0) + m[0].length;
  }
  if (!hasAction) {
    const trimmed = text.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  const rest = text.slice(lastIndex).trim();
  if (rest.length > 0) segments.push(rest);
  return segments;
}

/**
 * Lê a transcrição crua: um parágrafo por turno (`**Nome:** fala e/ou {ação}`).
 * Extrai apenas os segmentos de FALA (`speech`, fora de `{...}`) para verificação literal de fidelidade;
 * as ações `{...}` são transformadas livremente em prosa narrativa pelo Narrador.
 */
export function parseDialoguePage(text: string): DialogueLine[] {
  const lines: DialogueLine[] = [];
  for (const rawParagraph of text.split(/\n{2,}/)) {
    const p = rawParagraph.trim();
    if (p.length === 0) continue;
    const m = LABEL.exec(p);
    const speaker = m ? m[1]!.trim() : null;
    const body = m ? m[2]!.trim() : p;
    for (const seg of extractSpeechSegments(body)) {
      lines.push({ speaker, speech: seg });
    }
  }
  return lines;
}

/**
 * Detecta se a transcrição envolve múltiplos NPCs (3 ou mais participantes distintos: protagonista + 2+ NPCs).
 * Conta também turnos que só contêm `{ação}` para não subestimar personagens em cena.
 */
export function isMultiNpcTranscript(rawTranscript: string): boolean {
  const speakers = new Set<string>();
  for (const rawParagraph of rawTranscript.split(/\n{2,}/)) {
    const m = LABEL.exec(rawParagraph.trim());
    if (m) speakers.add(m[1]!.trim().toLowerCase());
  }
  return speakers.size >= 3;
}

/** Palavras comparáveis: sem caixa, acentos nem pontuação (travessões e vírgulas das marcações não contam). */
export function speechWords(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0);
}

/** Quantas vezes uma fala pode ser interrompida por marcações/gestos (cada interrupção é um "salto"). */
const MAX_JUMPS_PER_LINE = 3;

/** Máximo de palavras narrativas entre dois pedaços de uma mesma fala partida por uma marcação. */
const MAX_GAP_WORDS = 45;

export interface FidelityResult {
  ok: boolean;
  /** Palavras de fala que não foram encontradas (para diagnóstico/compatibilidade). */
  missing: string[];
  /** Falas originais (na ordem da transcrição) que foram omitidas ou alteradas na prosa. */
  missingLines: string[];
}

interface MatchCandidate {
  positions: number[];
  jumps: number;
  span: number;
}

/**
 * Tenta encaixar `words` em `hay` a partir de `startPos`, consumindo apenas índices onde `used[idx] === 0`.
 * Respeita `MAX_JUMPS_PER_LINE` e `MAX_GAP_WORDS` por interrupção.
 */
function tryMatchFrom(
  words: string[],
  startPos: number,
  hay: string[],
  used: Uint8Array,
  index: Map<string, number[]>,
): MatchCandidate | null {
  const matched: number[] = [startPos];
  let prev = startPos;
  let jumps = 0;

  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    // Caminho rápido: próxima palavra imediatamente contígua e livre
    if (prev + 1 < hay.length && used[prev + 1] === 0 && hay[prev + 1] === w) {
      prev++;
      matched.push(prev);
      continue;
    }

    // Precisou de uma interrupção (marcação narrativa no meio da fala)
    if (++jumps > MAX_JUMPS_PER_LINE) return null;

    const locs = index.get(w);
    if (!locs) return null;

    const minPos = prev + 1;
    const maxPos = Math.min(hay.length - 1, prev + 1 + MAX_GAP_WORDS);
    const nextWord = words[i + 1];

    let found = -1;
    let fallback = -1;
    for (let k = 0; k < locs.length; k++) {
      const pos = locs[k]!;
      if (pos < minPos) continue;
      if (pos > maxPos) break;
      if (used[pos] !== 0) continue;
      if (fallback < 0) fallback = pos;
      // Prefere ocorrência seguida pela próxima palavra da fala (evita casar palavra solta da narração)
      if (nextWord === undefined || (pos + 1 < hay.length && used[pos + 1] === 0 && hay[pos + 1] === nextWord)) {
        found = pos;
        break;
      }
    }
    if (found < 0) found = fallback;
    if (found < 0) return null;

    prev = found;
    matched.push(prev);
  }

  return { positions: matched, jumps, span: prev - startPos };
}

/**
 * Encontra o melhor encaixe livre de `words` em qualquer posição da prosa:
 * prefere menos interrupções (`jumps`) e, em caso de empate, menor extensão (`span`).
 */
function findBestMatch(
  words: string[],
  hay: string[],
  used: Uint8Array,
  index: Map<string, number[]>,
): MatchCandidate | null {
  const starts = index.get(words[0]!);
  if (!starts) return null;

  let best: MatchCandidate | null = null;
  for (let k = 0; k < starts.length; k++) {
    const startPos = starts[k]!;
    if (used[startPos] !== 0) continue;
    const cand = tryMatchFrom(words, startPos, hay, used, index);
    if (!cand) continue;
    if (!best || cand.jumps < best.jumps || (cand.jumps === best.jumps && cand.span < best.span)) {
      best = cand;
      if (best.jumps === 0) break; // Encaixe contíguo perfeito
    }
  }
  return best;
}

/** Coleta palavras de uma fala reprovada que não existem (livres) na prosa ou quebram a sequência. */
function collectMissingWords(words: string[], hay: string[], used: Uint8Array): string[] {
  const missing: string[] = [];
  let from = 0;
  for (const w of words) {
    let found = -1;
    for (let j = from; j < hay.length; j++) {
      if (used[j] === 0 && hay[j] === w) {
        found = j;
        break;
      }
    }
    if (found < 0) missing.push(w);
    else from = found + 1;
  }
  return missing.length > 0 ? missing : words;
}

/**
 * Confere que cada fala da transcrição aparece integralmente na prosa com as mesmas palavras
 * (independente da ordem entre falas, permitindo ao Narrador reagrupar conversas paralelas).
 *
 * - Falas mais longas são casadas primeiro e têm suas posições reservadas em `used`, evitando que
 *   uma fala curta ("Sim.") roube palavras de uma fala longa ("Sim, eu concordo") ou que uma única
 *   ocorrência na prosa satisfaça duas falas idênticas.
 * - Cada fala aceita até `MAX_JUMPS_PER_LINE` interrupções de até `MAX_GAP_WORDS` palavras para
 *   marcações narrativas e gestos; trocar, omitir ou reordenar palavras dentro da fala reprova.
 */
export function checkDialogueFidelity(rawTranscript: string, prose: string): FidelityResult {
  const hay = speechWords(prose);
  const used = new Uint8Array(hay.length);
  const index = new Map<string, number[]>();
  for (let i = 0; i < hay.length; i++) {
    const w = hay[i]!;
    let list = index.get(w);
    if (!list) {
      list = [];
      index.set(w, list);
    }
    list.push(i);
  }

  const parsed = parseDialoguePage(rawTranscript)
    .map((line, origIdx) => ({ origIdx, speech: line.speech, words: speechWords(line.speech) }))
    .filter((entry) => entry.words.length > 0);

  // Casa falas mais longas primeiro para proteger falas extensas contra colisão com falas curtas
  const byLengthDesc = [...parsed].sort((a, b) => b.words.length - a.words.length || a.origIdx - b.origIdx);

  const failedByOrigIdx = new Map<number, { speech: string; missingWords: string[] }>();
  for (const entry of byLengthDesc) {
    const match = findBestMatch(entry.words, hay, used, index);
    if (match) {
      for (const pos of match.positions) used[pos] = 1;
    } else {
      failedByOrigIdx.set(entry.origIdx, {
        speech: entry.speech,
        missingWords: collectMissingWords(entry.words, hay, used),
      });
    }
  }

  const missing: string[] = [];
  const missingLines: string[] = [];
  for (const entry of parsed) {
    const fail = failedByOrigIdx.get(entry.origIdx);
    if (!fail) continue;
    missingLines.push(fail.speech);
    missing.push(...fail.missingWords);
  }

  return { ok: missingLines.length === 0, missing, missingLines };
}

const INSTRUCTION_SINGLE = `Escreva agora a PÁGINA NARRATIVA que registra essa cena, em prosa literária no estilo definido para a história.

REGRAS DESTA PÁGINA:
1. Tudo o que está FORA de chaves {…} são FALAS ditas em voz alta: preserve TODAS as falas EXATAMENTE como estão, palavra por palavra e na mesma ordem, em discurso direto, introduzidas por travessão (—). Não resuma, não reescreva, não omita nem acrescente palavras dentro das falas.
2. Tudo o que está DENTRO de chaves {…} são AÇÕES FÍSICAS e gestos realizados na cena: transforme cada ação {…} em prosa narrativa literária na ordem exata em que aconteceu (sem copiar as chaves "{}" para o texto final). Você tem liberdade literária para redigir a ação em prosa, mas não deve omitir nenhuma ação realizada.
3. Entre e ao redor das falas e ações, acrescente o preenchimento narrativo necessário: gestos, olhares, ambiente, tom de voz e pausas. Você pode partir uma fala ao meio para inserir uma marcação ou a ação correspondente (ex.: — Lhe ofereço a cura, — disse ele, com malícia — apenas ao custo...), sem mudar as palavras da fala.
4. Cada fala fica em seu próprio parágrafo (com as marcações e gestos do próprio falante); a narração solta e as ações ficam em parágrafos próprios e curtos.
5. NÃO use os rótulos "Nome:", negrito nem chaves "{}" no texto final: quem fala e quem age é identificado pela própria narração.
6. NÃO avance a história além do que a conversa e as ações mostram e NÃO invente falas novas.`;

const INSTRUCTION_MULTI = `Escreva agora a PÁGINA NARRATIVA que registra essa cena, em prosa literária no estilo definido para a história.

REGRAS DESTA PÁGINA:
1. Tudo o que está FORA de chaves {…} são FALAS ditas em voz alta: preserve TODAS as falas EXATAMENTE como estão, palavra por palavra, em discurso direto, introduzidas por travessão (—). Não resuma, não reescreva, não omita nem acrescente palavras dentro das falas. Como há vários personagens em cena e podem existir conversas em paralelo, você PODE agrupar ou intercalar conversas paralelas para tornar a leitura mais fluida e menos caótica — desde que preserve integralmente todas as falas, mantenha a ordem causal interna de cada troca (pergunta antes de resposta) e mantenha no ponto certo eventos que afetam todos os presentes.
2. Tudo o que está DENTRO de chaves {…} são AÇÕES FÍSICAS e gestos realizados na cena: transforme cada ação {…} em prosa narrativa literária acompanhando o momento e a fala a que ela pertence (sem copiar as chaves "{}" para o texto final). Você tem liberdade literária para redigir a ação em prosa, mas não deve omitir nenhuma ação realizada.
3. Entre e ao redor das falas e ações, acrescente o preenchimento narrativo necessário: gestos, olhares, ambiente, tom de voz e pausas. Você pode partir uma fala ao meio para inserir uma marcação ou a ação correspondente (ex.: — Lhe ofereço a cura, — disse ele, com malícia — apenas ao custo...), sem mudar as palavras da fala.
4. Cada fala fica em seu próprio parágrafo (com as marcações e gestos do próprio falante); a narração solta e as ações ficam em parágrafos próprios e curtos.
5. NÃO use os rótulos "Nome:", negrito nem chaves "{}" no texto final: quem fala e quem age é identificado pela própria narração.
6. NÃO avance a história além do que a conversa e as ações mostram e NÃO invente falas novas.`;

/**
 * Pedido de narração de um diálogo: mesmo pipeline de docs/narrador.md#pipeline-do-payload (regras, mundo, corpus anterior), com a
 * transcrição no lugar da ação do jogador. `previousMissingLines` (ou `previousMissing`, de uma tentativa reprovada) vira um aviso.
 */
export function buildDialoguePageRequest(input: {
  session: Pick<Session, 'system_rules' | 'world_context'>;
  archives?: ArchiveSummaryRef[];
  /** Páginas ativas ANTERIORES à página do diálogo (as seguintes não entram no contexto). */
  precedingPages: Pick<Page, 'generated_text' | 'order_index'>[];
  rawTranscript: string;
  previousMissing?: string[];
  previousMissingLines?: string[];
}): NarratorRequestParts {
  const prefix = buildStoryPrefix(input.session, buildCorpus(input.precedingPages), input.archives);
  const instruction = isMultiNpcTranscript(input.rawTranscript) ? INSTRUCTION_MULTI : INSTRUCTION_SINGLE;

  let retry = '';
  if (input.previousMissingLines && input.previousMissingLines.length > 0) {
    const sample = input.previousMissingLines
      .slice(0, 4)
      .map((line) => `- «${line.length > 140 ? `${line.slice(0, 140)}…` : line}»`)
      .join('\n');
    retry =
      `\n\nATENÇÃO: a tentativa anterior omitiu ou alterou as seguintes falas da transcrição:\n${sample}\n` +
      `Copie cada fala exatamente palavra por palavra, sem trocar, resumir nem omitir termos.`;
  } else if (input.previousMissing && input.previousMissing.length > 0) {
    retry = `\n\nATENÇÃO: a tentativa anterior alterou ou omitiu palavras das falas (por exemplo: ${input.previousMissing
      .slice(0, 8)
      .join(', ')}). Copie cada fala exatamente como aparece na transcrição.`;
  }

  return {
    systemInstruction: input.session.system_rules,
    userText:
      `${prefix}\n\n# DIÁLOGO CONCLUÍDO\n` +
      `A cena de diálogo abaixo acabou de acontecer. Transcrição literal (um parágrafo por fala):\n\n${input.rawTranscript.trim()}\n\n` +
      `${instruction}${retry}`,
  };
}
