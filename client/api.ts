import { SseParser } from './sse';

// ---------------------------------------------------------------------------------------------
// Tipos espelhados do backend (src/db/types.ts e rotas).
// ---------------------------------------------------------------------------------------------
export type ThemeId = 'medieval' | 'cyberpunk' | 'pos-apocaliptico' | 'contemporaneo' | 'aventura';

export const THEMES: { id: ThemeId; label: string }[] = [
  { id: 'medieval', label: 'Medieval (Pergaminho)' },
  { id: 'aventura', label: 'Aventura (Guilda)' },
  { id: 'cyberpunk', label: 'Cyberpunk (Neon)' },
  { id: 'pos-apocaliptico', label: 'Pós-apocalíptico (Ferrugem)' },
  { id: 'contemporaneo', label: 'Contemporâneo (Minimalista)' },
];

export interface Session {
  id: string;
  title: string;
  system_rules: string;
  world_context: string;
  active_theme: ThemeId;
  token_limit: number;
  model: string | null;
  /** Narração automática das páginas novas (prosa e diálogo): true/false, ou null = herdar o padrão global. */
  tts_auto: boolean | null;
  /** Compartilhamento por permalink habilitado nesta crônica (irreversível depois de ligado). */
  share_enabled: boolean;
  /** Rascunho salvo automaticamente do prompt de página nova (vazio quando não há rascunho). */
  draft_prompt: string;
  /** Timestamp (epoch ms) da última alteração no `draft_prompt` (0 = nunca editado). */
  draft_updated_at?: number;
  created_at: string;
  updated_at: string;
}

/** Estado da narração em áudio de uma página (espelha `AudioInfo` em src/tts/service.ts). */
export interface AudioInfo {
  status: 'ready' | 'generating' | 'error';
  duration_ms?: number;
  bytes?: number;
  voice?: string;
  model?: string;
  created_at?: string;
  done?: number;
  total?: number;
  queued?: boolean;
  /** Esperando o limite de requisições por minuto da API; `wait_ms` é a espera estimada. */
  throttled?: boolean;
  wait_ms?: number;
  error?: string;
}

export interface Page {
  id: string;
  session_id: string;
  order_index: number;
  /** `dialogue`: página de um Modo Diálogo concluído (prosa com as falas literais); `narrative`: prosa do Narrador. */
  kind: 'narrative' | 'dialogue';
  /** Página de diálogo que ainda é a transcrição crua (`**Nome:** fala`): pode ser reprocessada em prosa. */
  raw_dialogue: boolean;
  /** Nome do interlocutor (somente páginas de diálogo). */
  npc_name: string | null;
  player_instruction: string | null;
  generated_text: string;
  model_identifier: string | null;
  is_archived: boolean;
  /** Narração em áudio (null = ainda não gerada). Vem do servidor; os controles de áudio a mantêm atualizada. */
  audio?: AudioInfo | null;
  /** Contexto compartilhado de página composta (vazio em páginas normais). */
  shared_context?: string;
  /** Quantidade de sub-partes persistidas (0 em páginas normais). */
  parts_count?: number;
  created_at: string;
  updated_at: string;
}

export interface PagePart {
  id: string;
  page_id: string;
  part_index: number;
  title: string;
  prompt: string;
  generated_text: string;
  created_at: string;
  updated_at: string;
}

export interface PagePartsResponse {
  page_id: string;
  shared_context: string;
  parts: PagePart[];
}

export interface Archive {
  id: string;
  session_id: string;
  volume_number: number;
  title: string;
  summary_text: string;
  covered_page_start_index: number;
  covered_page_end_index: number;
  created_at: string;
}

/** Metadados leves de uma página arquivada para o índice da gaveta (sem trafegar generated_text). */
export interface ArchivedPageSummary {
  id: string;
  order_index: number;
  kind: 'narrative' | 'dialogue';
  npc_name: string | null;
  word_count: number;
  char_count: number;
  audio?: AudioInfo | null;
}

export interface DialogueParticipant {
  id: string;
  dialogue_session_id: string;
  order_index: number;
  npc_name: string;
  dynamic_system_prompt: string;
  created_at: string;
}

export interface Dialogue {
  id: string;
  session_id: string;
  npc_name: string;
  /** Rótulo do jogador, inferido pelo Narrador ao abrir o diálogo (null = "Protagonista"). */
  player_name: string | null;
  /** Se definido, é um "Refazer diálogo": ao encerrar, substitui esta página. */
  redo_page_id: string | null;
  /** ID do participante cujo turno falhou e aguarda "Tentar novamente", ou null. */
  pending_participant_id?: string | null;
  /** Nome do participante cujo turno falhou, ou null. */
  pending_npc_name?: string | null;
  status: 'active' | 'concluded';
  created_at: string;
  /** Personagens (NPCs) participantes na roda de conversa, em ordem de turno. */
  participants?: DialogueParticipant[];
}

export interface DialogueMessage {
  id: string;
  dialogue_session_id: string;
  sender: 'player' | 'npc';
  content: string;
  speaker_name?: string | null;
  created_at: string;
}

export interface ModelInfo {
  id: string;
  displayName: string;
  description?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
}

export type NarratorThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export interface SettingsInfo {
  api_key_configured: boolean;
  default_model: string;
  default_system_rules: string;
  /** Prompt caching no Narrador (Gemini 4): desligado por padrão para evitar +25% quando há > 5 min entre páginas. */
  narrator_cache: boolean;
  /** Nível de raciocínio (thinkingLevel) do Narrador (Gemini 4): padrão `low`; tarefas auxiliares usam `minimal`. */
  narrator_thinking_level?: NarratorThinkingLevel;
  /** Percentual de HP restante para exibir alerta persistente na Doca (0 = desligado, padrão 20). */
  hp_alert_percent: number;
}

export interface TtsSettingsInfo {
  enabled: boolean;
  auto_default: boolean;
  model: string;
  voice: string;
  style: string;
  defaults: { enabled: boolean; auto_default: boolean; model: string; voice: string; style: string };
  models: { id: string; label: string }[];
  voices: { id: string; trait: string }[];
  style_max: number;
  usage: { count: number; bytes: number };
}

export interface ModelsInfo {
  models: ModelInfo[];
  default_model: string;
  effective_default_model: string;
  available: boolean;
}

export type HpState = 'green' | 'yellow' | 'red';

export interface TokenInfo {
  tokens_used: number;
  token_limit: number;
  model: string;
  hp_percent: number;
  state: HpState;
}

export type ActiveJobKind =
  | 'narrative_next'
  | 'narrative_regenerate'
  | 'narrative_composed'
  | 'dialogue_conclude'
  | 'dialogue_narrate'
  | 'dialogue_message'
  | 'dialogue_prepare_brains'
  | 'dialogue_generate_brain'
  | 'dialogue_edit_brain'
  | 'decompose'
  | 'compaction_preview'
  | 'compaction_refine';

export interface ActiveJobSnapshot {
  id: string;
  kind: ActiveJobKind;
  status: 'running' | 'completed' | 'error' | 'cancelled';
  model: string | null;
  text: string;
  status_event: Record<string, unknown> | null;
  meta: {
    replace_id?: string;
    keep_later?: boolean;
    dialogue_id?: string;
    player_instruction?: string;
    before_page_id?: string;
    later_count?: number;
    target_parts?: number;
    guidance?: string;
    covered_page_end_index?: number;
    npc_name?: string;
    participant_id?: string;
    brain_mode?: 'create' | 'edit';
  };
  result?: unknown;
  error?: string;
  created_at: number;
}

export type PendingWorkKind = 'composed' | 'decompose' | 'compaction' | 'npc_brain';

export interface PendingComposedPayload {
  mode: 'next' | 'regenerate';
  target_page_id?: string;
  player_instruction: string;
  shared_context: string;
  parts: { title: string; prompt: string }[];
  generated_parts: string[];
  model?: string;
  error_message?: string;
  later_count?: number;
}

export interface PendingDecomposePayload {
  player_instruction: string;
  before_page_id?: string;
  later_count?: number;
  target_parts?: number;
  guidance?: string;
  shared_context: string;
  parts: { title: string; prompt: string }[];
}

export interface PendingCompactionPayload extends CompactionPreview {
  title?: string;
}

export interface PendingNpcBrainPayload {
  dialogue_id: string;
  mode: 'create' | 'edit';
  participant_id?: string;
  npc_name: string;
  hint?: string;
  generated_brain: string;
  model?: string;
}

export interface PendingWorkPayloadMap {
  composed: PendingComposedPayload;
  decompose: PendingDecomposePayload;
  compaction: PendingCompactionPayload;
  npc_brain: PendingNpcBrainPayload;
}

export interface PendingWorkEntry<K extends PendingWorkKind = PendingWorkKind> {
  kind: K;
  payload: PendingWorkPayloadMap[K];
  updated_at: number;
}

export interface PendingWorkMap {
  composed?: PendingWorkEntry<'composed'>;
  decompose?: PendingWorkEntry<'decompose'>;
  compaction?: PendingWorkEntry<'compaction'>;
  npc_brain?: PendingWorkEntry<'npc_brain'>;
}

export interface SessionDetail {
  session: Session;
  pages: Page[];
  archives: Archive[];
  archived_pages?: ArchivedPageSummary[];
  active_dialogue: Dialogue | null;
  /** Nomes canônicos de NPCs já usados em diálogos desta crônica (para autocomplete no diálogo). */
  known_npcs?: string[];
  active_job?: ActiveJobSnapshot | null;
  pending_work?: PendingWorkMap;
  /** Revisão monotônica do estado da sessão no servidor (para o espelho SSE `/events`). */
  state_rev?: number;
  tts_enabled?: boolean;
  /** Percentual de HP restante para exibir alerta persistente na Doca (0 = desligado, padrão 20). */
  hp_alert_percent?: number;
}

export interface CompactionPreview {
  summary_text: string;
  covered_page_start_index: number;
  covered_page_end_index: number;
  pages_to_archive: number;
  pages_to_keep: number;
  next_volume_number: number;
  model: string;
}

export interface PageStatPoint {
  id: string;
  order_index: number;
  words: number;
  chars: number;
  kind: 'narrative' | 'dialogue';
  is_composed: boolean;
  parts_count: number;
  is_archived: boolean;
  volume_number: number | null;
  npc_name: string | null;
  model_identifier: string | null;
  created_at: string;
}

export interface VolumeStat {
  volume_number: number | null;
  label: string;
  pages: number;
  words: number;
  avg_words: number;
  audio_minutes: number;
  summary_words: number | null;
  compression_percent: number | null;
}

export interface PageExtremeRef {
  id: string;
  order_index: number;
  words: number;
  kind: 'narrative' | 'dialogue';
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
    buckets: { key: string; label: string; pages: number; words: number }[];
    most_productive_day: { date: string; label: string; pages: number; words: number } | null;
  };
  top_npcs: { name: string; dialogues: number; words: number }[];
  models: { model: string; pages: number; words: number; avg_words: number }[];
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

async function toApiError(res: Response): Promise<ApiError> {
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    /* corpo não-JSON */
  }
  const message = typeof body.error === 'string' ? body.error : `Erro HTTP ${res.status}`;
  return new ApiError(message, res.status, typeof body.code === 'string' ? body.code : undefined, body);
}

export async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('Não foi possível contatar o servidor.', 0);
  }
  if (!res.ok) throw await toApiError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

// ---------------------------------------------------------------------------------------------
// Eventos SSE emitidos por turnos narrativos (turnRunner.ts)
// ---------------------------------------------------------------------------------------------
export interface TurnStatus {
  phase: string;
  message: string;
  npc_name?: string;
  npc_names?: string[];
  index?: number;
  total?: number;
  attempt?: number;
}

export interface TurnHandlers {
  onStart?(model: string): void;
  onChunk?(text: string): void;
  onStatus?(status: TurnStatus): void;
  /** `narration`: só em páginas de diálogo — `fallback` = ficou a transcrição crua (o Narrador falhou). */
  onPage?(page: Page, discarded: number, narration?: 'narrated' | 'fallback'): void;
  /** O Narrador está refazendo a página de diálogo (falas alteradas); `attempt` é a nova tentativa. */
  onRetry?(attempt: number, of: number): void;
  onDialogueTrigger?(dialogue: { dialogue_id: string; npc_name: string }): void;
  /** Resultado final de jobs de modal (`decompose`, `compaction_preview`). */
  onResult?(result: unknown): void;
  /** Job cancelado explicitamente pelo usuário no servidor. */
  onCancelled?(): void;
  onError?(message: string): void;
}

async function consumeTurnStream(
  res: Response,
  handlers: TurnHandlers,
  signal?: AbortSignal,
  suppressDisconnectError = false,
): Promise<{ ok: boolean; cancelled: boolean; disconnected: boolean }> {
  if (!res.ok) throw await toApiError(res);
  if (!res.body) throw new ApiError('Resposta sem corpo.', res.status);

  const parser = new SseParser();
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  let ok = false;
  let sawError = false;
  let sawCancelled = false;

  const dispatch = (event: string, data: unknown) => {
    const d = (data ?? {}) as Record<string, unknown>;
    switch (event) {
      case 'start':
        handlers.onStart?.(String(d.model ?? ''));
        break;
      case 'chunk':
        handlers.onChunk?.(String(d.text ?? ''));
        break;
      case 'status':
        handlers.onStatus?.({
          phase: String(d.phase ?? ''),
          message: String(d.message ?? ''),
          ...(typeof d.npc_name === 'string' ? { npc_name: d.npc_name } : {}),
          ...(Array.isArray(d.npc_names)
            ? { npc_names: d.npc_names.filter((x): x is string => typeof x === 'string') }
            : {}),
          ...(typeof d.index === 'number' ? { index: d.index } : {}),
          ...(typeof d.total === 'number' ? { total: d.total } : {}),
          ...(typeof d.attempt === 'number' ? { attempt: d.attempt } : {}),
        });
        break;
      case 'page':
        handlers.onPage?.(
          d.page as Page,
          Number(d.discarded ?? 0),
          d.narration === 'fallback' || d.narration === 'narrated' ? d.narration : undefined,
        );
        break;
      case 'retry':
        handlers.onRetry?.(Number(d.attempt ?? 0), Number(d.of ?? 0));
        break;
      case 'dialogue_trigger':
        handlers.onDialogueTrigger?.({ dialogue_id: String(d.dialogue_id), npc_name: String(d.npc_name) });
        break;
      case 'result':
        handlers.onResult?.(data);
        break;
      case 'cancelled':
        sawCancelled = true;
        handlers.onCancelled?.();
        break;
      case 'error':
        sawError = true;
        handlers.onError?.(String(d.message ?? 'Falha na geração.'));
        break;
      case 'done':
        ok = !sawError && !sawCancelled;
        break;
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const m of parser.feed(decoder.decode(value, { stream: true }))) dispatch(m.event, m.data);
    }
  } catch {
    const disconnected = !signal?.aborted && !sawError && !sawCancelled;
    if (disconnected && !suppressDisconnectError) {
      handlers.onError?.('A conexão com o servidor foi interrompida.');
    }
    return { ok: false, cancelled: sawCancelled, disconnected };
  }
  const disconnected = !ok && !sawError && !sawCancelled && !signal?.aborted;
  if (disconnected && !suppressDisconnectError) {
    handlers.onError?.('A geração terminou sem resposta.');
  }
  return { ok, cancelled: sawCancelled, disconnected };
}

/**
 * POST com resposta SSE. Resolve ao encerrar o stream; erros HTTP anteriores à abertura do stream
 * viram `ApiError` (ex.: 409 `missing_api_key`, `truncation_required`).
 */
export async function streamTurn(
  url: string,
  body: unknown,
  handlers: TurnHandlers,
  signal?: AbortSignal,
  opts?: { suppressDisconnectError?: boolean },
): Promise<{ ok: boolean; cancelled: boolean; disconnected: boolean }> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body ?? {}),
      signal,
    });
  } catch {
    if (signal?.aborted) return { ok: false, cancelled: false, disconnected: false };
    throw new ApiError('Não foi possível contatar o servidor.', 0);
  }
  return consumeTurnStream(res, handlers, signal, opts?.suppressDisconnectError);
}

/** Reconecta via SSE ao job assíncrono em andamento na sessão (`GET /api/sessions/:id/active-job/stream`). */
export async function streamActiveJob(
  sessionId: string,
  handlers: TurnHandlers,
  signal?: AbortSignal,
  opts?: { suppressDisconnectError?: boolean },
): Promise<{ ok: boolean; cancelled: boolean; disconnected: boolean }> {
  let res: Response;
  try {
    res = await fetch(`/api/sessions/${sessionId}/active-job/stream`, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
      signal,
    });
  } catch {
    if (signal?.aborted) return { ok: false, cancelled: false, disconnected: false };
    throw new ApiError('Não foi possível reconectar ao servidor.', 0);
  }
  return consumeTurnStream(res, handlers, signal, opts?.suppressDisconnectError);
}

/** Cancela explicitamente o job assíncrono em andamento na sessão (1 clique). */
export function cancelActiveJob(sessionId: string): Promise<{ cancelled: boolean }> {
  return api<{ cancelled: boolean }>('POST', `/api/sessions/${sessionId}/active-job/cancel`, {});
}

/** Dispensa um resultado pronto de modal ou erro retido no servidor. */
export function dismissActiveJob(sessionId: string): Promise<{ dismissed: boolean }> {
  return api<{ dismissed: boolean }>('DELETE', `/api/sessions/${sessionId}/active-job`);
}

/** Persiste (autosave) um trabalho pendente editado em modal no SQLite do servidor. */
export function savePendingWork<K extends 'decompose' | 'compaction' | 'npc_brain'>(
  sessionId: string,
  kind: K,
  payload: PendingWorkPayloadMap[K],
  opts?: { keepalive?: boolean },
): Promise<{ entry: PendingWorkEntry<K> }> {
  if (opts?.keepalive) {
    return fetch(`/api/sessions/${encodeURIComponent(sessionId)}/pending-work/${kind}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload }),
      keepalive: true,
    }).then(async (res) => {
      if (!res.ok) throw await toApiError(res);
      return (await res.json()) as { entry: PendingWorkEntry<K> };
    });
  }
  return api<{ entry: PendingWorkEntry<K> }>('PUT', `/api/sessions/${sessionId}/pending-work/${kind}`, { payload });
}

/** Descarta explicitamente um trabalho pendente salvo no SQLite do servidor. */
export function deletePendingWork(sessionId: string, kind: PendingWorkKind): Promise<{ deleted: boolean }> {
  return api<{ deleted: boolean }>('DELETE', `/api/sessions/${sessionId}/pending-work/${kind}`);
}

export interface DialogueRoundHandlers {
  onPlayerTurn?: (msg: DialogueMessage) => void;
  onStatus?: (st: { npc_name: string; participant_id: string; index: number; total: number }) => void;
  onNpcTurn?: (msg: DialogueMessage, npcWantsToEnd: boolean) => void;
  onDone?: (info: { npc_wants_to_end: boolean }) => void;
  onError?: (err: { message: string; pending_participant_id: string | null; pending_npc_name: string | null }) => void;
}

/**
 * Executa uma rodada do Modo Diálogo via POST + SSE (`/api/dialogue/:id/message`), emitindo cada
 * turno (do jogador e de cada NPC participante) imediatamente conforme é concluído e persistido.
 */
export async function streamDialogueRound(
  dialogueId: string,
  body: { message?: string; pass_turn?: boolean; retry_pending?: boolean },
  handlers: DialogueRoundHandlers,
): Promise<{ ok: boolean }> {
  const res = await fetch(`/api/dialogue/${dialogueId}/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await toApiError(res);
  if (!res.body) throw new ApiError('Resposta sem corpo.', res.status);

  const parser = new SseParser();
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  let ok = false;
  let sawError = false;

  const dispatch = (event: string, data: unknown) => {
    const d = (data ?? {}) as Record<string, unknown>;
    switch (event) {
      case 'player_turn':
        if (d.message) handlers.onPlayerTurn?.(d.message as DialogueMessage);
        break;
      case 'status':
        handlers.onStatus?.({
          npc_name: String(d.npc_name ?? ''),
          participant_id: String(d.participant_id ?? ''),
          index: Number(d.index ?? 1),
          total: Number(d.total ?? 1),
        });
        break;
      case 'npc_turn':
        if (d.message) handlers.onNpcTurn?.(d.message as DialogueMessage, d.npc_wants_to_end === true);
        break;
      case 'done':
        ok = !sawError;
        handlers.onDone?.({ npc_wants_to_end: d.npc_wants_to_end === true });
        break;
      case 'error':
        sawError = true;
        handlers.onError?.({
          message: String(d.message ?? 'Falha na resposta do personagem.'),
          pending_participant_id: typeof d.pending_participant_id === 'string' ? d.pending_participant_id : null,
          pending_npc_name: typeof d.pending_npc_name === 'string' ? d.pending_npc_name : null,
        });
        break;
    }
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    for (const m of parser.feed(decoder.decode(value, { stream: true }))) dispatch(m.event, m.data);
  }
  return { ok };
}
