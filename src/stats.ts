import { formatVolumeHeading } from './ai/contextBuilder.js';
import type { ChronicleArchive, Page, PageKind } from './db/types.js';

export interface PageStatPoint {
  id: string;
  order_index: number;
  words: number;
  chars: number;
  kind: PageKind;
  is_composed: boolean;
  parts_count: number;
  is_archived: boolean;
  volume_number: number | null;
  npc_name: string | null;
  model_identifier: string | null;
  created_at: string;
}

export interface VolumeStat {
  /** Número do volume fechado, ou `null` para o Tomo atual (aberto). */
  volume_number: number | null;
  label: string;
  pages: number;
  words: number;
  avg_words: number;
  audio_minutes: number;
  /** Palavras da sinopse (somente volumes fechados). */
  summary_words: number | null;
  /** Percentual de redução da sinopse frente ao texto original do volume (0–100). */
  compression_percent: number | null;
}

export interface TimelineBucket {
  key: string;
  label: string;
  pages: number;
  words: number;
}

export interface NpcStat {
  name: string;
  dialogues: number;
  words: number;
}

export interface ModelStat {
  model: string;
  pages: number;
  words: number;
  avg_words: number;
}

export interface PageExtremeRef {
  id: string;
  order_index: number;
  words: number;
  kind: PageKind;
  is_archived: boolean;
  volume_number: number | null;
}

export interface ChronicleStats {
  totals: {
    words: number;
    chars: number;
    book_pages: number;
    reading_minutes: number;
    audio_minutes: number;
    pages_total: number;
    pages_active: number;
    pages_archived: number;
    pages_narrative: number;
    pages_dialogue: number;
    pages_composed: number;
    avg_words_per_page: number;
    longest_page: PageExtremeRef | null;
    shortest_page: PageExtremeRef | null;
    prompt_words: number;
    narrator_words: number;
    expansion_ratio: number | null;
    first_page_at: string | null;
    last_page_at: string | null;
    age_days: number;
  };
  volumes: VolumeStat[];
  pages: PageStatPoint[];
  timeline: {
    granularity: 'day' | 'week' | 'month';
    buckets: TimelineBucket[];
    most_productive_day: { date: string; label: string; pages: number; words: number } | null;
  };
  top_npcs: NpcStat[];
  models: ModelStat[];
}

export function countWords(text: string | null | undefined): number {
  if (!text) return 0;
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}

const STANDALONE_TITLES = new Set([
  'lorde',
  'lord',
  'lady',
  'sor',
  'sir',
  'meistre',
  'arquimeistre',
  'presidente',
  'rei',
  'rainha',
  'principe',
  'princesa',
  'senhor',
  'senhora',
  'capitao',
  'comandante',
  'mestre',
  'doutor',
  'dra',
  'dr',
  'guarda',
  'soldado',
]);

function normalizeNpcTokens(name: string): string[] {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, ''))
    .filter((t) => t.length > 0);
}

function tokensEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function isPrefixOrSuffix(shorter: string[], longer: string[]): boolean {
  if (shorter.length === 0 || shorter.length >= longer.length) return false;
  const isPrefix = shorter.every((t, i) => longer[i] === t);
  if (isPrefix) return true;
  const offset = longer.length - shorter.length;
  return shorter.every((t, i) => longer[offset + i] === t);
}

/**
 * Unifica variações óbvias de um mesmo NPC (com/sem sobrenome ou título, ex.: "Trever" + "Trever Adlas",
 * "Netero" + "Presidente Netero", "Eddard Stark" + "Lorde Eddard Stark") sem falsos positivos:
 * - Só mescla quando o nome menor é prefixo ou sufixo de palavras inteiras de EXATAMENTE UM nome maior.
 * - Ignora títulos genéricos isolados ("Lorde", "Sor", "Meistre", etc.) e nomes curtíssimos (< 3 letras).
 */
export function mergeNpcStats(entries: NpcStat[]): NpcStat[] {
  if (entries.length <= 1) return [...entries];

  // 1) Agrupa duplicatas exatas (diferença apenas de caixa/acentos/espaços)
  const exactMap = new Map<string, { name: string; tokens: string[]; dialogues: number; words: number }>();
  for (const e of entries) {
    const tokens = normalizeNpcTokens(e.name);
    if (tokens.length === 0) continue;
    const key = tokens.join(' ');
    const cur = exactMap.get(key);
    if (!cur) {
      exactMap.set(key, { name: e.name.trim(), tokens, dialogues: e.dialogues, words: e.words });
    } else {
      cur.dialogues += e.dialogues;
      cur.words += e.words;
    }
  }

  const items = [...exactMap.values()];
  // Ordena do maior número de palavras para o menor, para encadear merges (ex.: Eddard -> Eddard Stark -> Lorde Eddard Stark)
  items.sort((a, b) => b.tokens.length - a.tokens.length || b.dialogues - a.dialogues || a.name.localeCompare(b.name));

  // Para cada item, resolve qual índice (mais completo) é o alvo canônico, se houver exatamente 1
  const canonicalOf = new Array<number>(items.length).fill(-1);
  const resolveRoot = (idx: number): number => {
    let cur = idx;
    while (canonicalOf[cur] !== -1) cur = canonicalOf[cur]!;
    return cur;
  };

  for (let i = 0; i < items.length; i++) {
    const shorter = items[i]!;
    const joinedLen = shorter.tokens.join('').length;
    if (joinedLen < 3) continue;
    if (shorter.tokens.length === 1 && STANDALONE_TITLES.has(shorter.tokens[0]!)) continue;

    const matchingRoots = new Set<number>();
    for (let j = 0; j < i; j++) {
      const longer = items[j]!;
      if (longer.tokens.length <= shorter.tokens.length) continue;
      if (isPrefixOrSuffix(shorter.tokens, longer.tokens)) {
        matchingRoots.add(resolveRoot(j));
      }
    }
    if (matchingRoots.size === 1) {
      const [target] = matchingRoots;
      if (target !== undefined && !tokensEqual(shorter.tokens, items[target]!.tokens)) {
        canonicalOf[i] = target;
      }
    }
  }

  const merged = new Map<number, NpcStat>();
  for (let i = 0; i < items.length; i++) {
    const root = resolveRoot(i);
    const cur = merged.get(root) ?? { name: items[root]!.name, dialogues: 0, words: 0 };
    cur.dialogues += items[i]!.dialogues;
    cur.words += items[i]!.words;
    merged.set(root, cur);
  }

  return [...merged.values()].sort(
    (a, b) => b.dialogues - a.dialogues || b.words - a.words || a.name.localeCompare(b.name),
  );
}

/** Extrai YYYY-MM-DD de um timestamp SQLite (`YYYY-MM-DD HH:MM:SS` ou ISO). */
function toDayKey(ts: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(ts.trim());
  return m ? m[1]! : ts.slice(0, 10);
}

function formatDayLabel(dayKey: string): string {
  const parts = dayKey.split('-');
  if (parts.length !== 3) return dayKey;
  return `${parts[2]}/${parts[1]}`;
}

function formatMonthLabel(monthKey: string): string {
  const parts = monthKey.split('-');
  if (parts.length !== 2) return monthKey;
  return `${parts[1]}/${parts[0]!.slice(2)}`;
}

/** Retorna a segunda-feira (YYYY-MM-DD) da semana UTC de um `dayKey`. */
function toWeekKey(dayKey: string): string {
  const d = new Date(`${dayKey}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dayKey;
  const day = d.getUTCDay(); // 0=dom, 1=seg...
  const diff = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}

/**
 * Calcula o painel completo de estatísticas de uma crônica a partir dos registros do SQLite.
 * Função pura e determinística (sem I/O nem chamadas à IA).
 */
export function computeChronicleStats(input: {
  pages: Page[];
  archives: ChronicleArchive[];
  /** Participantes de diálogos concluídos mapeados por `page_id` (para ranking multi-NPC). */
  participantsByPage?: Map<string, string[]>;
  now?: Date;
}): ChronicleStats {
  const sortedPages = [...input.pages].sort((a, b) => a.order_index - b.order_index);
  const sortedArchives = [...input.archives].sort((a, b) => a.volume_number - b.volume_number);

  const volumeForOrder = (orderIndex: number): number | null => {
    for (const a of sortedArchives) {
      if (orderIndex >= a.covered_page_start_index && orderIndex <= a.covered_page_end_index) {
        return a.volume_number;
      }
    }
    return null;
  };

  let totalWords = 0;
  let totalChars = 0;
  let activeCount = 0;
  let archivedCount = 0;
  let narrativeCount = 0;
  let dialogueCount = 0;
  let composedCount = 0;
  let promptWords = 0;
  let narratorWords = 0;
  let longest: PageExtremeRef | null = null;
  let shortest: PageExtremeRef | null = null;

  const pagePoints: PageStatPoint[] = [];
  const volumeAccum = new Map<number | null, { pages: number; words: number }>();
  const dayAccum = new Map<string, { pages: number; words: number }>();
  const npcAccum = new Map<string, { dialogues: number; words: number }>();
  const modelAccum = new Map<string, { pages: number; words: number }>();

  for (const p of sortedPages) {
    const words = countWords(p.generated_text);
    const chars = p.generated_text.length;
    const volNum = p.is_archived ? volumeForOrder(p.order_index) : null;
    const isComposed = (p.parts_count ?? 0) > 0;

    totalWords += words;
    totalChars += chars;
    if (p.is_archived) archivedCount++;
    else activeCount++;
    if (p.kind === 'dialogue') dialogueCount++;
    else narrativeCount++;
    if (isComposed) composedCount++;

    // Taxa de expansão: apenas páginas narrativas com prompt digitado pelo jogador
    if (p.kind === 'narrative' && p.player_instruction && p.player_instruction.trim().length > 0) {
      promptWords += countWords(p.player_instruction);
      narratorWords += words;
    }

    const ref: PageExtremeRef = {
      id: p.id,
      order_index: p.order_index,
      words,
      kind: p.kind,
      is_archived: p.is_archived,
      volume_number: volNum,
    };
    if (!longest || words > longest.words) longest = ref;
    if (!shortest || words < shortest.words) shortest = ref;

    pagePoints.push({
      id: p.id,
      order_index: p.order_index,
      words,
      chars,
      kind: p.kind,
      is_composed: isComposed,
      parts_count: p.parts_count ?? 0,
      is_archived: p.is_archived,
      volume_number: volNum,
      npc_name: p.npc_name,
      model_identifier: p.model_identifier,
      created_at: p.created_at,
    });

    // Volume / Tomo atual
    const vEntry = volumeAccum.get(volNum) ?? { pages: 0, words: 0 };
    vEntry.pages += 1;
    vEntry.words += words;
    volumeAccum.set(volNum, vEntry);

    // Atividade por dia
    const dayKey = toDayKey(p.created_at);
    const dEntry = dayAccum.get(dayKey) ?? { pages: 0, words: 0 };
    dEntry.pages += 1;
    dEntry.words += words;
    dayAccum.set(dayKey, dEntry);

    // Ranking de NPCs em Modo Diálogo
    if (p.kind === 'dialogue') {
      const fromTable = input.participantsByPage?.get(p.id);
      const names =
        fromTable && fromTable.length > 0
          ? fromTable
          : p.npc_name
            ? p.npc_name
                .split(/,\s*|\s+e\s+/)
                .map((s) => s.trim())
                .filter((s) => s.length > 0)
            : [];
      for (const name of new Set(names)) {
        const entry = npcAccum.get(name) ?? { dialogues: 0, words: 0 };
        entry.dialogues += 1;
        entry.words += words;
        npcAccum.set(name, entry);
      }
    }

    // Comparativo por modelo
    if (p.model_identifier) {
      const mEntry = modelAccum.get(p.model_identifier) ?? { pages: 0, words: 0 };
      mEntry.pages += 1;
      mEntry.words += words;
      modelAccum.set(p.model_identifier, mEntry);
    }
  }

  // Volumes fechados + Tomo atual
  const volumes: VolumeStat[] = [];
  for (const a of sortedArchives) {
    const acc = volumeAccum.get(a.volume_number) ?? { pages: 0, words: 0 };
    const summaryWords = countWords(a.summary_text);
    const compression =
      acc.words > 0 ? Math.max(0, Math.min(100, Math.round(((acc.words - summaryWords) / acc.words) * 100))) : null;
    volumes.push({
      volume_number: a.volume_number,
      label: formatVolumeHeading(a.volume_number, a.title),
      pages: acc.pages,
      words: acc.words,
      avg_words: acc.pages > 0 ? Math.round(acc.words / acc.pages) : 0,
      audio_minutes: acc.words > 0 ? Math.max(1, Math.round(acc.words / 150)) : 0,
      summary_words: summaryWords,
      compression_percent: compression,
    });
  }
  const activeAcc = volumeAccum.get(null);
  if (activeAcc && activeAcc.pages > 0) {
    volumes.push({
      volume_number: null,
      label: 'Tomo atual',
      pages: activeAcc.pages,
      words: activeAcc.words,
      avg_words: Math.round(activeAcc.words / activeAcc.pages),
      audio_minutes: activeAcc.words > 0 ? Math.max(1, Math.round(activeAcc.words / 150)) : 0,
      summary_words: null,
      compression_percent: null,
    });
  }

  // Timeline (dia / semana / mês) + dia mais produtivo
  const sortedDays = [...dayAccum.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  let mostProductive: { date: string; label: string; pages: number; words: number } | null = null;
  for (const [date, info] of sortedDays) {
    if (!mostProductive || info.words > mostProductive.words) {
      mostProductive = { date, label: formatDayLabel(date), pages: info.pages, words: info.words };
    }
  }

  let granularity: 'day' | 'week' | 'month' = 'day';
  if (sortedDays.length > 90) granularity = 'month';
  else if (sortedDays.length > 24) granularity = 'week';

  const bucketMap = new Map<string, { label: string; pages: number; words: number }>();
  for (const [dayKey, info] of sortedDays) {
    let key: string;
    let label: string;
    if (granularity === 'day') {
      key = dayKey;
      label = formatDayLabel(dayKey);
    } else if (granularity === 'week') {
      key = toWeekKey(dayKey);
      label = `Sem ${formatDayLabel(key)}`;
    } else {
      key = dayKey.slice(0, 7);
      label = formatMonthLabel(key);
    }
    const b = bucketMap.get(key) ?? { label, pages: 0, words: 0 };
    b.pages += info.pages;
    b.words += info.words;
    bucketMap.set(key, b);
  }
  const buckets: TimelineBucket[] = [...bucketMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, b]) => ({ key, ...b }));

  // Idade da crônica em dias
  const firstAt = sortedPages[0]?.created_at ?? null;
  const lastAt = sortedPages.at(-1)?.created_at ?? null;
  let ageDays = 0;
  if (firstAt) {
    const firstDate = new Date(`${toDayKey(firstAt)}T00:00:00Z`);
    const refNow = input.now ?? new Date();
    const todayUtc = Date.UTC(refNow.getUTCFullYear(), refNow.getUTCMonth(), refNow.getUTCDate());
    if (!Number.isNaN(firstDate.getTime())) {
      ageDays = Math.max(1, Math.floor((todayUtc - firstDate.getTime()) / 86_400_000) + 1);
    }
  }

  const topNpcs: NpcStat[] = mergeNpcStats(
    [...npcAccum.entries()].map(([name, v]) => ({ name, dialogues: v.dialogues, words: v.words })),
  ).slice(0, 10);

  const models: ModelStat[] = [...modelAccum.entries()]
    .map(([model, v]) => ({
      model,
      pages: v.pages,
      words: v.words,
      avg_words: v.pages > 0 ? Math.round(v.words / v.pages) : 0,
    }))
    .sort((a, b) => b.pages - a.pages || b.words - a.words);

  const pagesTotal = sortedPages.length;
  return {
    totals: {
      words: totalWords,
      chars: totalChars,
      book_pages: totalWords > 0 ? Math.max(1, Math.round(totalWords / 300)) : 0,
      reading_minutes: totalWords > 0 ? Math.max(1, Math.round(totalWords / 200)) : 0,
      audio_minutes: totalWords > 0 ? Math.max(1, Math.round(totalWords / 150)) : 0,
      pages_total: pagesTotal,
      pages_active: activeCount,
      pages_archived: archivedCount,
      pages_narrative: narrativeCount,
      pages_dialogue: dialogueCount,
      pages_composed: composedCount,
      avg_words_per_page: pagesTotal > 0 ? Math.round(totalWords / pagesTotal) : 0,
      longest_page: longest,
      shortest_page: shortest,
      prompt_words: promptWords,
      narrator_words: narratorWords,
      expansion_ratio: promptWords > 0 ? Number((narratorWords / promptWords).toFixed(1)) : null,
      first_page_at: firstAt,
      last_page_at: lastAt,
      age_days: ageDays,
    },
    volumes,
    pages: pagePoints,
    timeline: {
      granularity,
      buckets,
      most_productive_day: mostProductive,
    },
    top_npcs: topNpcs,
    models,
  };
}
