export interface Session {
  id: string;
  title: string;
  system_rules: string;
  world_context: string;
  active_theme: string;
  token_limit: number;
  /** Modelo Gemini da sessão; null = usar o padrão global. */
  model: string | null;
  /** Narração automática das páginas novas (prosa e diálogo): true/false, ou null = usar o padrão global. */
  tts_auto: boolean | null;
  /** Compartilhamento por permalink habilitado nesta crônica (irreversível depois de ligado). */
  share_enabled: boolean;
  /** Rascunho salvo automaticamente do prompt de uma página nova (vazio quando não há rascunho). */
  draft_prompt: string;
  /** Timestamp (epoch ms) da última alteração no `draft_prompt` (0 = nunca editado). */
  draft_updated_at: number;
  created_at: string;
  updated_at: string;
}

/** `narrative`: prosa do Narrador; `dialogue`: a transcrição de uma conversa com um NPC, gravada como está. */
export type PageKind = 'narrative' | 'dialogue';

export interface Page {
  id: string;
  session_id: string;
  order_index: number;
  player_instruction: string | null;
  generated_text: string;
  model_identifier: string | null;
  is_archived: boolean;
  kind: PageKind;
  /** Nome do NPC (somente `kind = 'dialogue'`). A persona secreta do NPC nunca está na página. */
  npc_name: string | null;
  /** Página de diálogo que ainda guarda a transcrição crua (`**Nome:** fala`): pode ser narrada depois. */
  raw_dialogue: boolean;
  /** Contexto compartilhado de uma página composta (vazio para páginas simples). */
  shared_context: string;
  /** Quantidade de sub-partes salvas em `narrative_page_parts` (0 para páginas simples). */
  parts_count: number;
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

/** Metadados leves de uma página arquivada para o índice da gaveta (sem trafegar generated_text). */
export interface ArchivedPageSummary {
  id: string;
  order_index: number;
  kind: PageKind;
  npc_name: string | null;
  word_count: number;
  char_count: number;
}

export interface ChronicleArchive {
  id: string;
  session_id: string;
  volume_number: number;
  /** Título opcional dado pelo jogador ao volume (vazio quando não nomeado). */
  title: string;
  summary_text: string;
  covered_page_start_index: number;
  covered_page_end_index: number;
  created_at: string;
}

export type DialogueStatus = 'active' | 'concluded';

export interface DialogueSession {
  id: string;
  session_id: string;
  npc_name: string;
  dynamic_system_prompt: string;
  status: DialogueStatus;
  created_at: string;
  /** Como o protagonista é chamado na conversa (inferido pelo Narrador); null = "Protagonista". */
  player_name: string | null;
  /** Página gerada por este diálogo (preenchida ao encerrar; o diálogo some junto com a página). */
  page_id: string | null;
  /** Página de diálogo que este diálogo ativo vai substituir ao ser encerrado ("refazer diálogo"). */
  redo_page_id: string | null;
  /** ID do participante em `dialogue_participants` cujo turno falhou e aguarda "Tentar novamente", ou null. */
  pending_participant_id?: string | null;
  /** 1 se a rodada interrompida por erro havia começado com "Passar a vez" sem fala de NPC ainda, 0 caso contrário. */
  pending_pass_turn?: number;
}

export interface DialogueParticipant {
  id: string;
  dialogue_session_id: string;
  order_index: number;
  npc_name: string;
  dynamic_system_prompt: string;
  created_at: string;
}

export interface DialogueMessage {
  id: string;
  dialogue_session_id: string;
  sender: 'player' | 'npc';
  content: string;
  /** Nome do personagem que falou (preenchido quando `sender = 'npc'`). */
  speaker_name: string | null;
  created_at: string;
}

export type PendingWorkKind = 'composed' | 'decompose' | 'compaction' | 'npc_brain';

export interface PendingComposedPayload {
  mode: 'next' | 'regenerate';
  target_page_id?: string;
  player_instruction: string;
  shared_context: string;
  parts: { title: string; prompt: string }[];
  generated_parts: string[];
  last_trigger?: {
    activate: boolean;
    npc_name?: string;
    npc_names?: string[];
    player_name?: string;
    reason?: string;
  };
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

export interface PendingCompactionPayload {
  title?: string;
  summary_text: string;
  covered_page_start_index: number;
  covered_page_end_index: number;
  pages_to_archive: number;
  pages_to_keep: number;
  next_volume_number: number;
  model: string;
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
