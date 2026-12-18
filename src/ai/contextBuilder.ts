import type { ChronicleArchive, Page, Session } from '../db/types.js';

export interface NarratorRequestParts {
  /** Item 1 do pipeline (docs/narrador.md#pipeline-do-payload): regras de narração, enviadas como system instruction. */
  systemInstruction: string;
  /** Itens 2, 3 e 4: contexto do mundo, sinopses dos volumes, corpus narrativo e input do jogador, num único turno de usuário. */
  userText: string;
}

export type ArchiveSummaryRef = Pick<ChronicleArchive, 'volume_number' | 'summary_text'> &
  Partial<Pick<ChronicleArchive, 'title'>>;

const WORLD_HEADER = '# CONTEXTO DO MUNDO';
const CHRONICLE_HEADER = '# CRÔNICA ANTERIOR (volumes compactados)';
const CORPUS_HEADER = '# CORPUS NARRATIVO (história até aqui)';
const COMPOSED_SHARED_CONTEXT_HEADER = '# CONTEXTO COMPARTILHADO DESTA PÁGINA COMPOSTA (aplica-se a todas as partes)';
const COMPOSED_GENERATED_PARTS_HEADER = '# PARTES JÁ NARRADAS DESTA PÁGINA COMPOSTA';
const INPUT_HEADER = '# AÇÃO / ESBOÇO DO JOGADOR PARA A PRÓXIMA CENA';

/** Formata o rótulo de um volume: "Volume N — Título" (ou "Volume N" se sem título). */
export function formatVolumeHeading(volumeNumber: number, title?: string | null): string {
  const clean = title?.replace(/\s+/g, ' ').trim();
  return clean ? `Volume ${volumeNumber} — ${clean}` : `Volume ${volumeNumber}`;
}

/** Concatena em ordem cronológica as sinopses dos volumes compactados para injeção dinâmica no contexto. */
export function buildChronicleSummary(archives: ArchiveSummaryRef[]): string {
  return [...archives]
    .sort((a, b) => a.volume_number - b.volume_number)
    .map((a) => {
      const summary = a.summary_text.trim();
      if (!summary) return '';
      return `## ${formatVolumeHeading(a.volume_number, a.title)}\n${summary}`;
    })
    .filter((s) => s.length > 0)
    .join('\n\n');
}

/**
 * Corpus narrativo: concatenação cronológica do `generated_text` das páginas informadas.
 *
 * Por desenho (docs/narrador.md#isolamento-das-meta-instruções), o `player_instruction` das páginas NUNCA entra aqui — o corpus é prosa
 * pura. Quem chama deve passar apenas páginas ativas e anteriores ao ponto de geração.
 */
export function buildCorpus(pages: Pick<Page, 'generated_text' | 'order_index'>[]): string {
  return [...pages]
    .sort((a, b) => a.order_index - b.order_index)
    .map((b) => b.generated_text.trim())
    .filter((t) => t.length > 0)
    .join('\n\n');
}

/** Monta o texto "estável" (mundo + volumes compactados + corpus), prefixo comum a toda chamada da sessão. */
export function buildStoryPrefix(
  session: Pick<Session, 'world_context'>,
  corpus: string,
  archives: ArchiveSummaryRef[] = [],
): string {
  const sections: string[] = [];
  sections.push(`${WORLD_HEADER}\n${session.world_context.trim() || '(sem contexto definido)'}`);
  const chronicle = buildChronicleSummary(archives);
  if (chronicle) {
    sections.push(`${CHRONICLE_HEADER}\n${chronicle}`);
  }
  sections.push(`${CORPUS_HEADER}\n${corpus || '(a história ainda não começou)'}`);
  return sections.join('\n\n');
}

/**
 * Pipeline de payload do Narrador (docs/narrador.md#pipeline-do-payload):
 *   1. System instruction  2. Contexto do mundo  3. Volumes compactados  4. Corpus consolidado  5. Input do jogador.
 *
 * Função pura e determinística: facilita testar a regra de isolamento de meta-instruções.
 */
export function buildNarratorRequest(input: {
  session: Pick<Session, 'system_rules' | 'world_context'>;
  /** Volumes já compactados da crônica, injetados dinamicamente entre o mundo e o corpus ativo. */
  archives?: ArchiveSummaryRef[];
  /** Páginas ativas que precedem o ponto de geração, em qualquer ordem. */
  precedingPages: Pick<Page, 'generated_text' | 'order_index'>[];
  playerInstruction: string;
}): NarratorRequestParts {
  const prefix = buildStoryPrefix(input.session, buildCorpus(input.precedingPages), input.archives);
  return {
    systemInstruction: input.session.system_rules,
    userText: `${prefix}\n\n${INPUT_HEADER}\n${input.playerInstruction.trim()}`,
  };
}

/**
 * Monta o payload de uma parte de página composta mantendo o prefixo estável para o prompt cache:
 *   1. Mundo + Crônica + Corpus anterior (estável nas N partes)
 *   2. Contexto compartilhado desta página composta (estável nas N partes, gravado em cache já na Parte 1)
 *   3. Partes já narradas desta página composta (append-only nas Partes 2..N)
 *   4. Ação / esboço da parte atual.
 */
export function buildComposedNarratorRequest(input: {
  session: Pick<Session, 'system_rules' | 'world_context'>;
  archives?: ArchiveSummaryRef[];
  precedingPages: Pick<Page, 'generated_text' | 'order_index'>[];
  sharedContext?: string;
  generatedParts?: string[];
  partInstruction: string;
}): NarratorRequestParts {
  const sections: string[] = [buildStoryPrefix(input.session, buildCorpus(input.precedingPages), input.archives)];
  const shared = input.sharedContext?.trim();
  if (shared) {
    sections.push(`${COMPOSED_SHARED_CONTEXT_HEADER}\n${shared}`);
  }
  const generated = (input.generatedParts ?? []).map((t) => t.trim()).filter((t) => t.length > 0);
  if (generated.length > 0) {
    sections.push(`${COMPOSED_GENERATED_PARTS_HEADER}\n${generated.join('\n\n')}`);
  }
  sections.push(`${INPUT_HEADER}\n${input.partInstruction.trim()}`);
  return {
    systemInstruction: input.session.system_rules,
    userText: sections.join('\n\n'),
  };
}
