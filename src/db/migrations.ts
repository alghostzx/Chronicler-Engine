import type { Db } from './connection.js';
import { isLegacyUuidV4, parseSqliteTimestampMs, uuidv7 } from './uuidv7.js';

/**
 * Migrações do banco (SQLite `PRAGMA user_version`).
 *
 * Política (alpha): bancos existentes são migrados. Só se quebra o banco (exigindo apagar `./data`)
 * quando migrar for muito problemático ou inflaria o programa com migrações demais — e isso deve ser
 * dito no README e em docs/modelo-de-dados.md. Cada migração roda numa transação, junto com a troca do
 * `user_version`; falhando, nada é alterado. Antes de migrar um banco em arquivo, o runner faz uma
 * cópia (`<arquivo>.v<versão-antiga>.bak`).
 *
 * Para criar uma migração: aumente `SCHEMA_VERSION` em `schema.ts`, atualize `SCHEMA_SQL` (banco novo)
 * e acrescente aqui `{ version: N, up }`. O teste `migrations.test.ts` compara o schema obtido pelos
 * dois caminhos (banco novo × migrado a partir da versão anterior).
 */
export interface Migration {
  /** Versão do schema depois de aplicada. */
  version: number;
  description: string;
  /** Quando `true`, desliga FKs fora da transação e valida `PRAGMA foreign_key_check` antes do commit. */
  disableForeignKeys?: boolean;
  up(db: Db): void;
}

/**
 * Menor versão de schema que ainda sabe migrar. Bancos mais antigos (1 e 2, da fase pré-alpha, sem
 * `page_audio`/`auto_vacuum`) são recusados com uma mensagem clara.
 */
export const MIN_MIGRATABLE_VERSION = 3;

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 4,
    description: 'diálogo como página (kind/npc_name em páginas; page_id/redo_page_id/player_name em diálogos; tts_auto_dialogue)',
    up(db) {
      db.exec(`
        ALTER TABLE sessions ADD COLUMN tts_auto_dialogue INTEGER;
        ALTER TABLE narrative_pages ADD COLUMN kind TEXT NOT NULL DEFAULT 'narrative' CHECK (kind IN ('narrative', 'dialogue'));
        ALTER TABLE narrative_pages ADD COLUMN npc_name TEXT;
        ALTER TABLE dialogue_sessions ADD COLUMN player_name TEXT;
        ALTER TABLE dialogue_sessions ADD COLUMN page_id TEXT REFERENCES narrative_pages(id) ON DELETE CASCADE;
        ALTER TABLE dialogue_sessions ADD COLUMN redo_page_id TEXT REFERENCES narrative_pages(id) ON DELETE CASCADE;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_dialogue_page ON dialogue_sessions(page_id) WHERE page_id IS NOT NULL;
        -- Diálogos concluídos antes desta versão já viraram páginas de prosa (a "costura"): ficam como
        -- páginas normais e as conversas brutas, sem página ligada, são descartadas (mensagens em cascata).
        DELETE FROM dialogue_sessions WHERE status = 'concluded';
      `);
    },
  },
  {
    version: 5,
    description: 'diálogo narrado (narrative_pages.raw_dialogue: página de diálogo com a transcrição crua)',
    up(db) {
      db.exec(`
        ALTER TABLE narrative_pages ADD COLUMN raw_dialogue INTEGER NOT NULL DEFAULT 0 CHECK (raw_dialogue IN (0, 1));
        -- Todas as páginas de diálogo criadas até a v4 guardam a transcrição crua.
        UPDATE narrative_pages SET raw_dialogue = 1 WHERE kind = 'dialogue';
      `);
    },
  },
  {
    version: 6,
    description: 'narração automática única (remove sessions.tts_auto_dialogue e a configuração global dos diálogos)',
    up(db) {
      db.exec(`
        ALTER TABLE sessions DROP COLUMN tts_auto_dialogue;
        DELETE FROM app_settings WHERE key = 'tts_auto_dialogue_default';
      `);
    },
  },
  {
    version: 7,
    description: 'cache de trechos de áudio por página (page_audio_chunks)',
    up(db) {
      db.exec(`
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
        CREATE INDEX IF NOT EXISTS idx_audio_chunks_lookup
            ON page_audio_chunks(page_id, chunk_sha256, voice, model, style);
      `);
    },
  },
  {
    version: 8,
    description: 'diálogo multi-NPC (dialogue_participants) e speaker_name em dialogue_messages',
    up(db) {
      db.exec(`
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
        ALTER TABLE dialogue_messages ADD COLUMN speaker_name TEXT;
        INSERT INTO dialogue_participants (id, dialogue_session_id, order_index, npc_name, dynamic_system_prompt, created_at)
          SELECT id || '-p1', id, 1, npc_name, dynamic_system_prompt, created_at FROM dialogue_sessions;
        UPDATE dialogue_messages
          SET speaker_name = (SELECT npc_name FROM dialogue_sessions WHERE dialogue_sessions.id = dialogue_messages.dialogue_session_id)
          WHERE sender = 'npc';
      `);
    },
  },
  {
    version: 9,
    description: 'ponto de parada de turno pendente em dialogue_sessions (pending_participant_id e pending_pass_turn)',
    up(db) {
      db.exec(`
        ALTER TABLE dialogue_sessions ADD COLUMN pending_participant_id TEXT;
        ALTER TABLE dialogue_sessions ADD COLUMN pending_pass_turn INTEGER NOT NULL DEFAULT 0;
      `);
    },
  },
  {
    version: 10,
    description: 'compartilhamento por crônica (share_enabled), cache de capas (share_covers) e migração retroativa de UUIDv4 para UUIDv7',
    disableForeignKeys: true,
    up(db) {
      db.exec(`
        ALTER TABLE sessions ADD COLUMN share_enabled INTEGER NOT NULL DEFAULT 0 CHECK (share_enabled IN (0, 1));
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
      `);

      // Gera mapa de remapeamento UUIDv4 (e legado `<uuidv4>-pN`) -> UUIDv7 preservando o timestamp `created_at` de cada registro.
      const buildIdMap = (table: string, orderBy = 'created_at ASC, rowid ASC'): Map<string, string> => {
        const rows = db.prepare(`SELECT id, created_at FROM ${table} ORDER BY ${orderBy}`).all() as {
          id: string;
          created_at: string | null;
        }[];
        const map = new Map<string, string>();
        let prevMs = 0;
        for (const row of rows) {
          if (!isLegacyUuidV4(row.id)) continue;
          let ms = parseSqliteTimestampMs(row.created_at);
          if (ms <= prevMs) ms = prevMs + 1;
          prevMs = ms;
          map.set(row.id, uuidv7(ms));
        }
        return map;
      };

      const remapColumn = (table: string, column: string, map: Map<string, string>): void => {
        if (map.size === 0) return;
        const stmt = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`);
        for (const [oldId, newId] of map) {
          stmt.run(newId, oldId);
        }
      };

      const sessionMap = buildIdMap('sessions');
      const pageMap = buildIdMap('narrative_pages', 'session_id ASC, order_index ASC');
      const archiveMap = buildIdMap('chronicle_archives', 'session_id ASC, volume_number ASC');
      const dialogueMap = buildIdMap('dialogue_sessions');
      const participantMap = buildIdMap('dialogue_participants', 'dialogue_session_id ASC, order_index ASC');
      const messageMap = buildIdMap('dialogue_messages');

      // 1. sessions e todas as FKs para sessions.id
      remapColumn('sessions', 'id', sessionMap);
      remapColumn('narrative_pages', 'session_id', sessionMap);
      remapColumn('chronicle_archives', 'session_id', sessionMap);
      remapColumn('dialogue_sessions', 'session_id', sessionMap);

      // 2. narrative_pages e todas as FKs para narrative_pages.id
      remapColumn('narrative_pages', 'id', pageMap);
      remapColumn('page_audio', 'page_id', pageMap);
      remapColumn('page_audio_chunks', 'page_id', pageMap);
      remapColumn('dialogue_sessions', 'page_id', pageMap);
      remapColumn('dialogue_sessions', 'redo_page_id', pageMap);

      // 3. chronicle_archives
      remapColumn('chronicle_archives', 'id', archiveMap);

      // 4. dialogue_sessions e FKs filhas
      remapColumn('dialogue_sessions', 'id', dialogueMap);
      remapColumn('dialogue_participants', 'dialogue_session_id', dialogueMap);
      remapColumn('dialogue_messages', 'dialogue_session_id', dialogueMap);

      // 5. dialogue_participants e pending_participant_id
      remapColumn('dialogue_participants', 'id', participantMap);
      remapColumn('dialogue_sessions', 'pending_participant_id', participantMap);

      // 6. dialogue_messages
      remapColumn('dialogue_messages', 'id', messageMap);
    },
  },
  {
    version: 11,
    description: 'autosave do rascunho de prompt de página nova (sessions.draft_prompt)',
    up(db) {
      db.exec(`ALTER TABLE sessions ADD COLUMN draft_prompt TEXT NOT NULL DEFAULT '';`);
    },
  },
  {
    version: 12,
    description: 'título opcional dos volumes (chronicle_archives.title)',
    up(db) {
      db.exec(`ALTER TABLE chronicle_archives ADD COLUMN title TEXT NOT NULL DEFAULT '';`);
    },
  },
  {
    version: 13,
    description: 'sub-partes persistidas de páginas compostas (narrative_pages.shared_context + narrative_page_parts)',
    up(db) {
      db.exec(`
        ALTER TABLE narrative_pages ADD COLUMN shared_context TEXT NOT NULL DEFAULT '';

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

        CREATE INDEX IF NOT EXISTS idx_narrative_page_parts_page ON narrative_page_parts(page_id, part_index);
      `);
    },
  },
  {
    version: 14,
    description: 'persistência de trabalhos de IA pendentes (session_pending_work) e sessions.draft_updated_at',
    up(db) {
      db.exec(`
        ALTER TABLE sessions ADD COLUMN draft_updated_at INTEGER NOT NULL DEFAULT 0;

        CREATE TABLE IF NOT EXISTS session_pending_work (
            session_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('composed', 'decompose', 'compaction', 'npc_brain')),
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (session_id, kind),
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );
      `);
    },
  },
];
