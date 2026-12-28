/**
 * Schema SQLite do Chronicler Engine (docs/modelo-de-dados.md).
 *
 * Ajustes em relação à especificação original (ver docs/modelo-de-dados.md):
 *  - `sessions.model`: modelo Gemini escolhido para a sessão (NULL = padrão global).
 *  - `UNIQUE (session_id, order_index)` em `narrative_pages`.
 *  - `UNIQUE (session_id, volume_number)` em `chronicle_archives`.
 *  - Índice único parcial garantindo no máximo um diálogo `active` por sessão.
 *
 * Versão 2: "blocos" viraram "páginas" (`narrative_pages`, `covered_page_*`). O projeto é
 * pré-pré-alpha: não há migração entre versões — bancos antigos são recusados com uma mensagem clara.
 *
 * Versão 3: narração por voz. `page_audio` guarda o MP3 (BLOB) de cada página narrada, em tabela
 * separada para que listar páginas nunca carregue áudio; `sessions.tts_auto` liga/desliga a geração
 * automática por sessão (NULL = herda o padrão global).
 *
 * Versão 4: o diálogo executado vira uma página (`narrative_pages.kind = 'dialogue'`, com `npc_name`).
 * `dialogue_sessions.page_id` liga o diálogo concluído à sua página (some junto com ela) e guarda a
 * persona do NPC para refazer o diálogo; `redo_page_id` marca o diálogo ativo que vai substituir uma
 * página; `player_name` é o nome do protagonista na conversa (inferido pelo Narrador).
 *
 * Versão 5: `narrative_pages.raw_dialogue` marca a página de diálogo que ainda guarda a transcrição crua
 * (`**Nome:** fala`): as criadas antes do diálogo narrado e as que caíram no fallback. Só essas ganham o
 * botão "Narrar diálogo"; narrar (ou encerrar com sucesso) deixa a marca em 0.
 *
 * Versão 6: sai `sessions.tts_auto_dialogue` (e a configuração global dos diálogos): a narração
 * automática é uma só (`sessions.tts_auto` + padrão global) e vale para páginas de prosa e de diálogo.
 *
 * Versão 7: cache de trechos de áudio por página (`page_audio_chunks`). Guarda cada trecho sintetizado
 * (WAV) associado à página, permitindo reaproveitar trechos inalterados após edições pontuais de texto.
 *
 * Versão 11: autosave do rascunho de prompt de página nova (`sessions.draft_prompt`).
 *
 * Versão 12: título opcional dos volumes (`chronicle_archives.title`).
 *
 * Versão 13: persistência das sub-partes de páginas compostas (`narrative_pages.shared_context` e
 * tabela filha `narrative_page_parts`).
 *
 * Versão 14: persistência de trabalhos de IA pendentes (`session_pending_work`) e timestamp de rascunho
 * (`sessions.draft_updated_at`) para sincronização segura entre clientes.
 *
 * A partir da versão 4 o projeto (alpha) migra bancos existentes: ver `migrations.ts`. Esta constante
 * descreve o schema de um banco NOVO; a ordem das colunas acrescentadas é a mesma dos `ALTER TABLE`
 * da migração (um teste confere que os dois caminhos geram o mesmo schema).
 */
export const SCHEMA_VERSION = 14;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    system_rules TEXT NOT NULL,
    world_context TEXT NOT NULL,
    active_theme TEXT DEFAULT 'medieval',
    token_limit INTEGER DEFAULT 1000000,
    model TEXT,
    tts_auto INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    share_enabled INTEGER NOT NULL DEFAULT 0 CHECK (share_enabled IN (0, 1)),
    draft_prompt TEXT NOT NULL DEFAULT '',
    draft_updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS narrative_pages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    order_index INTEGER NOT NULL,
    player_instruction TEXT,
    generated_text TEXT NOT NULL,
    model_identifier TEXT,
    is_archived BOOLEAN DEFAULT FALSE,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    kind TEXT NOT NULL DEFAULT 'narrative' CHECK (kind IN ('narrative', 'dialogue')),
    npc_name TEXT,
    raw_dialogue INTEGER NOT NULL DEFAULT 0 CHECK (raw_dialogue IN (0, 1)),
    shared_context TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
    UNIQUE (session_id, order_index)
);

CREATE TABLE IF NOT EXISTS narrative_page_parts (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL,
    part_index INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL,
    generated_text TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (page_id) REFERENCES narrative_pages(id) ON DELETE CASCADE,
    UNIQUE (page_id, part_index)
);

CREATE TABLE IF NOT EXISTS chronicle_archives (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    volume_number INTEGER NOT NULL,
    summary_text TEXT NOT NULL,
    covered_page_start_index INTEGER NOT NULL,
    covered_page_end_index INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    title TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
    UNIQUE (session_id, volume_number)
);

CREATE TABLE IF NOT EXISTS dialogue_sessions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    npc_name TEXT NOT NULL,
    dynamic_system_prompt TEXT NOT NULL,
    status TEXT CHECK(status IN ('active', 'concluded')) DEFAULT 'active',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    player_name TEXT,
    page_id TEXT REFERENCES narrative_pages(id) ON DELETE CASCADE,
    redo_page_id TEXT REFERENCES narrative_pages(id) ON DELETE CASCADE,
    pending_participant_id TEXT,
    pending_pass_turn INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS dialogue_participants (
    id TEXT PRIMARY KEY,
    dialogue_session_id TEXT NOT NULL,
    order_index INTEGER NOT NULL,
    npc_name TEXT NOT NULL,
    dynamic_system_prompt TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (dialogue_session_id) REFERENCES dialogue_sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_dialogue_participants ON dialogue_participants(dialogue_session_id, order_index);

CREATE TABLE IF NOT EXISTS dialogue_messages (
    id TEXT PRIMARY KEY,
    dialogue_session_id TEXT NOT NULL,
    sender TEXT CHECK(sender IN ('player', 'npc')) NOT NULL,
    content TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    speaker_name TEXT,
    FOREIGN KEY (dialogue_session_id) REFERENCES dialogue_sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS page_audio (
    page_id TEXT PRIMARY KEY,
    text_sha256 TEXT NOT NULL,
    voice TEXT NOT NULL,
    model TEXT NOT NULL,
    style TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT 'audio/mpeg',
    duration_ms INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    audio BLOB NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (page_id) REFERENCES narrative_pages(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS page_audio_chunks (
    page_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    chunk_sha256 TEXT NOT NULL,
    voice TEXT NOT NULL,
    model TEXT NOT NULL,
    style TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    audio BLOB NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (page_id, chunk_index),
    FOREIGN KEY (page_id) REFERENCES narrative_pages(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pages_order ON narrative_pages(session_id, order_index);
CREATE INDEX IF NOT EXISTS idx_dialogue_msgs ON dialogue_messages(dialogue_session_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_dialogue
    ON dialogue_sessions(session_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS idx_dialogue_page
    ON dialogue_sessions(page_id) WHERE page_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audio_chunks_lookup
    ON page_audio_chunks(page_id, chunk_sha256, voice, model, style);

CREATE TABLE IF NOT EXISTS share_covers (
    cache_key TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    theme TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    png BLOB NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_share_covers_session ON share_covers(session_id);
CREATE INDEX IF NOT EXISTS idx_narrative_page_parts_page ON narrative_page_parts(page_id, part_index);

CREATE TABLE IF NOT EXISTS session_pending_work (
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('composed', 'decompose', 'compaction', 'npc_brain')),
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, kind),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
`;
