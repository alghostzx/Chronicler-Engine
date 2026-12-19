import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/connection.js';
import { SCHEMA_VERSION } from '../src/db/schema.js';
import { MIGRATIONS, MIN_MIGRATABLE_VERSION } from '../src/db/migrations.js';
import { isLegacyUuidV4, isUuidV7 } from '../src/db/uuidv7.js';
import { SCHEMA_V3_SQL } from './fixtures/schemaV3.js';

/** Cria um banco em arquivo no schema v3 (como o de um usuário que ainda não atualizou) com dados. */
function bancoV3(seed = true): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronicler-mig-'));
  const file = path.join(dir, 'chronicler.db');
  const raw = new Database(file);
  raw.pragma('foreign_keys = ON');
  raw.pragma('auto_vacuum = INCREMENTAL');
  raw.exec(SCHEMA_V3_SQL);
  raw.pragma('user_version = 3');
  if (seed) {
    raw.exec(`
      INSERT INTO app_settings (key, value) VALUES ('gemini_api_key', 'segredo'), ('tts_voice', 'Gacrux');
      INSERT INTO sessions (id, title, system_rules, world_context, tts_auto) VALUES ('s1', 'Crônica', 'regras', 'mundo', 1);
      INSERT INTO narrative_pages (id, session_id, order_index, player_instruction, generated_text) VALUES
        ('p1', 's1', 1, 'abre', 'Prosa um.'), ('p2', 's1', 2, '[Diálogo com Elena]', 'Costura em prosa.');
      INSERT INTO page_audio (page_id, text_sha256, voice, model, style, duration_ms, bytes, audio) VALUES ('p1', 'h', 'Gacrux', 'm', 's', 1000, 3, x'010203');
      INSERT INTO dialogue_sessions (id, session_id, npc_name, dynamic_system_prompt, status) VALUES
        ('d-old', 's1', 'Elena', 'persona', 'concluded'), ('d-live', 's1', 'Guarda', 'persona 2', 'active');
      INSERT INTO dialogue_messages (id, dialogue_session_id, sender, content) VALUES
        ('m1', 'd-old', 'player', 'oi'), ('m2', 'd-live', 'player', 'olá');
    `);
  }
  raw.close();
  return file;
}

const columns = (db: Database.Database, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }[])
    .map((c) => `${c.name}|${c.type}|${c.notnull}|${c.dflt_value}|${c.pk}`)
    .sort();
const schemaObjects = (db: Database.Database) =>
  (db.prepare(`SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all() as { type: string; name: string }[]).map((o) => `${o.type}:${o.name}`);

describe('migrações do banco', () => {
  it('as versões são sequenciais e terminam em SCHEMA_VERSION', () => {
    const versions = MIGRATIONS.map((m) => m.version);
    expect(versions).toEqual(Array.from({ length: SCHEMA_VERSION - MIN_MIGRATABLE_VERSION }, (_, i) => MIN_MIGRATABLE_VERSION + 1 + i));
  });

  it('migrar o v3 produz o mesmo schema de um banco novo (tabelas, colunas e índices)', () => {
    const migrated = openDatabase(bancoV3(false));
    const fresh = openDatabase(':memory:');
    expect(migrated.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(schemaObjects(migrated)).toEqual(schemaObjects(fresh));
    for (const table of ['sessions', 'narrative_pages', 'dialogue_sessions', 'dialogue_participants', 'dialogue_messages', 'page_audio', 'page_audio_chunks', 'chronicle_archives', 'share_covers', 'app_settings']) {
      expect(columns(migrated, table), table).toEqual(columns(fresh, table));
    }
    // as chaves estrangeiras com cascata das colunas novas também valem no banco migrado
    const fks = (db: Database.Database) => (db.prepare('PRAGMA foreign_key_list(dialogue_sessions)').all() as { from: string; table: string; on_delete: string }[]).map((f) => `${f.from}->${f.table}:${f.on_delete}`).sort();
    expect(fks(migrated)).toEqual(fks(fresh));
    expect(migrated.pragma('foreign_key_check')).toEqual([]);
  });

  it('preserva os dados (chave, crônicas, páginas, áudio) e acerta os diálogos', () => {
    const file = bancoV3();
    const db = openDatabase(file);
    expect(db.prepare(`SELECT value FROM app_settings WHERE key = 'gemini_api_key'`).get()).toEqual({ value: 'segredo' });
    expect(db.prepare('SELECT title, tts_auto FROM sessions').get()).toEqual({ title: 'Crônica', tts_auto: 1 });
    expect(db.prepare('SELECT id, kind, npc_name, generated_text FROM narrative_pages ORDER BY order_index').all()).toEqual([
      { id: 'p1', kind: 'narrative', npc_name: null, generated_text: 'Prosa um.' },
      { id: 'p2', kind: 'narrative', npc_name: null, generated_text: 'Costura em prosa.' },
    ]);
    expect(db.prepare('SELECT bytes, length(audio) AS n FROM page_audio').get()).toEqual({ bytes: 3, n: 3 });
    // a conversa concluída (já virou prosa antes) é descartada; a ativa continua, sem página ligada
    expect(db.prepare('SELECT id, status, player_name, page_id, redo_page_id FROM dialogue_sessions').all()).toEqual([
      { id: 'd-live', status: 'active', player_name: null, page_id: null, redo_page_id: null },
    ]);
    expect(db.prepare('SELECT id FROM dialogue_messages').all()).toEqual([{ id: 'm2' }]);
  });

  it('v4 → v5: páginas de diálogo existentes viram transcrição crua (raw_dialogue = 1); as narrativas não', () => {
    // banco "v4": o v3 + a primeira migração
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronicler-mig-'));
    const file = path.join(dir, 'chronicler.db');
    const raw = new Database(file);
    raw.pragma('foreign_keys = ON');
    raw.exec(SCHEMA_V3_SQL);
    MIGRATIONS[0]!.up(raw);
    raw.pragma('user_version = 4');
    raw.exec(`
      INSERT INTO sessions (id, title, system_rules, world_context) VALUES ('s1', 'Crônica', 'r', 'w');
      INSERT INTO narrative_pages (id, session_id, order_index, player_instruction, generated_text, kind, npc_name) VALUES
        ('p1', 's1', 1, 'abre', 'Prosa.', 'narrative', NULL),
        ('p2', 's1', 2, NULL, '**Kira:** Oi.\\n\\n**Elena:** Olá.', 'dialogue', 'Elena');
    `);
    raw.close();

    const db = openDatabase(file);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT id, kind, raw_dialogue FROM narrative_pages ORDER BY order_index').all()).toEqual([
      { id: 'p1', kind: 'narrative', raw_dialogue: 0 },
      { id: 'p2', kind: 'dialogue', raw_dialogue: 1 },
    ]);
    expect(fs.existsSync(`${file}.v4.bak`)).toBe(true);
    db.close();
  });

  it('v5 → v6: some a opção própria dos diálogos (coluna e padrão global); a narração automática única e o resto ficam', () => {
    // banco "v5": o v3 + as duas primeiras migrações
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronicler-mig-'));
    const file = path.join(dir, 'chronicler.db');
    const raw = new Database(file);
    raw.pragma('foreign_keys = ON');
    raw.exec(SCHEMA_V3_SQL);
    MIGRATIONS[0]!.up(raw);
    MIGRATIONS[1]!.up(raw);
    raw.pragma('user_version = 5');
    raw.exec(`
      INSERT INTO app_settings (key, value) VALUES ('tts_auto_default', '1'), ('tts_auto_dialogue_default', '1'), ('tts_voice', 'Gacrux');
      INSERT INTO sessions (id, title, system_rules, world_context, tts_auto, tts_auto_dialogue) VALUES ('s1', 'Crônica', 'r', 'w', NULL, 0);
      INSERT INTO narrative_pages (id, session_id, order_index, player_instruction, generated_text) VALUES ('p1', 's1', 1, 'abre', 'Prosa.');
    `);
    raw.close();

    const db = openDatabase(file);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    const cols = (db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).not.toContain('tts_auto_dialogue');
    expect(db.prepare('SELECT title, tts_auto FROM sessions').get()).toEqual({ title: 'Crônica', tts_auto: null });
    expect(db.prepare('SELECT key FROM app_settings ORDER BY key').all()).toEqual([{ key: 'tts_auto_default' }, { key: 'tts_voice' }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM narrative_pages').get()).toEqual({ n: 1 });
    expect(fs.existsSync(`${file}.v5.bak`)).toBe(true);
    db.close();
  });

  it('v6 → v7: cria page_audio_chunks sem tocar nos dados de page_audio existentes', () => {
    // banco "v6": o v3 + as três primeiras migrações
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronicler-mig-'));
    const file = path.join(dir, 'chronicler.db');
    const raw = new Database(file);
    raw.pragma('foreign_keys = ON');
    raw.exec(SCHEMA_V3_SQL);
    MIGRATIONS[0]!.up(raw);
    MIGRATIONS[1]!.up(raw);
    MIGRATIONS[2]!.up(raw);
    raw.pragma('user_version = 6');
    raw.exec(`
      INSERT INTO sessions (id, title, system_rules, world_context, tts_auto) VALUES ('s1', 'Crônica', 'r', 'w', 1);
      INSERT INTO narrative_pages (id, session_id, order_index, player_instruction, generated_text) VALUES ('p1', 's1', 1, 'abre', 'Prosa.');
      INSERT INTO page_audio (page_id, text_sha256, voice, model, style, duration_ms, bytes, audio) VALUES ('p1', 'hash123', 'Gacrux', 'm', 's', 1000, 3, x'010203');
    `);
    raw.close();

    const db = openDatabase(file);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    // Tabela page_audio_chunks existe e está vazia
    expect(db.prepare('SELECT COUNT(*) AS n FROM page_audio_chunks').get()).toEqual({ n: 0 });
    // page_audio anterior permanece intacto
    expect(db.prepare('SELECT text_sha256, bytes, length(audio) AS n FROM page_audio WHERE page_id = ?').get('p1')).toEqual({
      text_sha256: 'hash123',
      bytes: 3,
      n: 3,
    });
    expect(fs.existsSync(`${file}.v6.bak`)).toBe(true);
    db.close();
  });

  it('v7 → v8: cria dialogue_participants e preenche speaker_name das falas de NPC existentes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronicler-mig-'));
    const file = path.join(dir, 'chronicler.db');
    const raw = new Database(file);
    raw.pragma('foreign_keys = ON');
    raw.exec(SCHEMA_V3_SQL);
    MIGRATIONS[0]!.up(raw);
    MIGRATIONS[1]!.up(raw);
    MIGRATIONS[2]!.up(raw);
    MIGRATIONS[3]!.up(raw);
    raw.pragma('user_version = 7');
    raw.exec(`
      INSERT INTO sessions (id, title, system_rules, world_context) VALUES ('s1', 'Crônica', 'r', 'w');
      INSERT INTO dialogue_sessions (id, session_id, npc_name, dynamic_system_prompt, status) VALUES
        ('d1', 's1', 'Elena', 'Persona da Elena', 'active');
      INSERT INTO dialogue_messages (id, dialogue_session_id, sender, content) VALUES
        ('m1', 'd1', 'player', 'Oi'),
        ('m2', 'd1', 'npc', 'Olá');
    `);
    raw.close();

    const db = openDatabase(file);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT id, dialogue_session_id, order_index, npc_name, dynamic_system_prompt FROM dialogue_participants').all()).toEqual([
      {
        id: 'd1-p1',
        dialogue_session_id: 'd1',
        order_index: 1,
        npc_name: 'Elena',
        dynamic_system_prompt: 'Persona da Elena',
      },
    ]);
    expect(db.prepare('SELECT id, sender, speaker_name FROM dialogue_messages ORDER BY id').all()).toEqual([
      { id: 'm1', sender: 'player', speaker_name: null },
      { id: 'm2', sender: 'npc', speaker_name: 'Elena' },
    ]);
    expect(fs.existsSync(`${file}.v7.bak`)).toBe(true);
    db.close();
  });

  it('v8 → v9: adiciona pending_participant_id e pending_pass_turn em dialogue_sessions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronicler-mig-'));
    const file = path.join(dir, 'chronicler.db');
    const raw = new Database(file);
    raw.pragma('foreign_keys = ON');
    raw.exec(SCHEMA_V3_SQL);
    MIGRATIONS[0]!.up(raw);
    MIGRATIONS[1]!.up(raw);
    MIGRATIONS[2]!.up(raw);
    MIGRATIONS[3]!.up(raw);
    MIGRATIONS[4]!.up(raw);
    raw.pragma('user_version = 8');
    raw.exec(`
      INSERT INTO sessions (id, title, system_rules, world_context) VALUES ('s1', 'Crônica', 'r', 'w');
      INSERT INTO dialogue_sessions (id, session_id, npc_name, dynamic_system_prompt, status) VALUES
        ('d1', 's1', 'Elena', 'Persona da Elena', 'active');
    `);
    raw.close();

    const db = openDatabase(file);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT id, pending_participant_id, pending_pass_turn FROM dialogue_sessions WHERE id = ?').get('d1')).toEqual({
      id: 'd1',
      pending_participant_id: null,
      pending_pass_turn: 0,
    });
    expect(fs.existsSync(`${file}.v8.bak`)).toBe(true);
    db.close();
  });

  it('v9 → v10: migra todos os UUIDv4 para UUIDv7 preservando FKs (áudio, chunks, diálogos, participantes, mensagens) e cria share_enabled + share_covers', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronicler-mig-'));
    const file = path.join(dir, 'chronicler.db');
    const raw = new Database(file);
    raw.pragma('foreign_keys = ON');
    raw.exec(SCHEMA_V3_SQL);
    for (const m of MIGRATIONS.filter((x) => x.version <= 9)) m.up(raw);
    raw.pragma('user_version = 9');

    const sOld = '11111111-1111-4111-8111-111111111111';
    const p1Old = '22222222-2222-4222-8222-222222222221';
    const p2Old = '22222222-2222-4222-8222-222222222222';
    const aOld = '33333333-3333-4333-8333-333333333333';
    const dDoneOld = '44444444-4444-4444-8444-444444444441';
    const dLiveOld = '44444444-4444-4444-8444-444444444442';
    const part1Old = `${dDoneOld}-p1`; // padrão legado da migração v8
    const part2Old = '55555555-5555-4555-8555-555555555552';
    const msgOld = '66666666-6666-4666-8666-666666666666';

    raw.exec(`
      INSERT INTO sessions (id, title, system_rules, world_context, created_at) VALUES
        ('${sOld}', 'Crônica V9', 'r', 'w', '2026-05-01 10:00:00');
      INSERT INTO narrative_pages (id, session_id, order_index, player_instruction, generated_text, is_archived, kind, npc_name, created_at) VALUES
        ('${p1Old}', '${sOld}', 1, 'i1', 'Prosa 1', 1, 'narrative', NULL, '2026-05-01 10:01:00'),
        ('${p2Old}', '${sOld}', 2, 'i2', 'Prosa diálogo', 0, 'dialogue', 'Elena', '2026-05-01 10:02:00');
      INSERT INTO page_audio (page_id, text_sha256, voice, model, style, duration_ms, bytes, audio) VALUES
        ('${p1Old}', 'h1', 'Algenib', 'gemini-3.8-flash-tts', 's', 1200, 3, x'010203');
      INSERT INTO page_audio_chunks (page_id, chunk_index, chunk_sha256, voice, model, style, duration_ms, audio) VALUES
        ('${p1Old}', 0, 'c1', 'Algenib', 'gemini-3.8-flash-tts', 's', 1200, x'040506');
      INSERT INTO chronicle_archives (id, session_id, volume_number, summary_text, covered_page_start_index, covered_page_end_index, created_at) VALUES
        ('${aOld}', '${sOld}', 1, 'Sinopse V1', 1, 1, '2026-05-01 10:05:00');
      INSERT INTO dialogue_sessions (id, session_id, npc_name, dynamic_system_prompt, status, page_id, redo_page_id, pending_participant_id, created_at) VALUES
        ('${dDoneOld}', '${sOld}', 'Elena', 'P1', 'concluded', '${p2Old}', NULL, NULL, '2026-05-01 10:01:30'),
        ('${dLiveOld}', '${sOld}', 'Guarda', 'P2', 'active', NULL, '${p2Old}', '${part2Old}', '2026-05-01 10:10:00');
      INSERT INTO dialogue_participants (id, dialogue_session_id, order_index, npc_name, dynamic_system_prompt, created_at) VALUES
        ('${part1Old}', '${dDoneOld}', 1, 'Elena', 'P1', '2026-05-01 10:01:30'),
        ('${part2Old}', '${dLiveOld}', 1, 'Guarda', 'P2', '2026-05-01 10:10:00');
      INSERT INTO dialogue_messages (id, dialogue_session_id, sender, content, speaker_name, created_at) VALUES
        ('${msgOld}', '${dLiveOld}', 'player', 'Olá guarda', NULL, '2026-05-01 10:11:00');
    `);
    raw.close();

    const db = openDatabase(file);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(fs.existsSync(`${file}.v9.bak`)).toBe(true);

    // Todos os IDs migrados agora são UUIDv7 (nenhum UUIDv4 restante)
    const session = db.prepare('SELECT id, title, share_enabled FROM sessions').get() as { id: string; title: string; share_enabled: number };
    expect(isUuidV7(session.id)).toBe(true);
    expect(isLegacyUuidV4(session.id)).toBe(false);
    expect(session.share_enabled).toBe(0);

    const pages = db.prepare('SELECT id, session_id, order_index FROM narrative_pages ORDER BY order_index').all() as {
      id: string;
      session_id: string;
      order_index: number;
    }[];
    expect(pages).toHaveLength(2);
    expect(pages.every((p) => isUuidV7(p.id) && p.session_id === session.id)).toBe(true);
    expect(pages[0]!.id < pages[1]!.id).toBe(true); // ordem cronológica do UUIDv7

    // Áudio e chunks continuam ligados à Página 1
    expect(db.prepare('SELECT page_id, bytes FROM page_audio').get()).toEqual({ page_id: pages[0]!.id, bytes: 3 });
    expect(db.prepare('SELECT page_id, chunk_index FROM page_audio_chunks').get()).toEqual({ page_id: pages[0]!.id, chunk_index: 0 });

    // Archive ligado à sessão
    const archive = db.prepare('SELECT id, session_id FROM chronicle_archives').get() as { id: string; session_id: string };
    expect(isUuidV7(archive.id)).toBe(true);
    expect(archive.session_id).toBe(session.id);

    // Diálogos, participantes (inclusive o legado `-p1`) e pending_participant_id preservam todos os vínculos
    const dDone = db.prepare("SELECT id, page_id FROM dialogue_sessions WHERE status = 'concluded'").get() as { id: string; page_id: string };
    const dLive = db.prepare("SELECT id, redo_page_id, pending_participant_id FROM dialogue_sessions WHERE status = 'active'").get() as {
      id: string;
      redo_page_id: string;
      pending_participant_id: string;
    };
    expect(isUuidV7(dDone.id)).toBe(true);
    expect(dDone.page_id).toBe(pages[1]!.id);
    expect(isUuidV7(dLive.id)).toBe(true);
    expect(dLive.redo_page_id).toBe(pages[1]!.id);
    expect(isUuidV7(dLive.pending_participant_id)).toBe(true);

    const participants = db.prepare('SELECT id, dialogue_session_id, npc_name FROM dialogue_participants ORDER BY npc_name').all() as {
      id: string;
      dialogue_session_id: string;
      npc_name: string;
    }[];
    expect(participants.every((p) => isUuidV7(p.id))).toBe(true);
    expect(participants.find((p) => p.npc_name === 'Guarda')!.id).toBe(dLive.pending_participant_id);
    expect(participants.find((p) => p.npc_name === 'Elena')!.dialogue_session_id).toBe(dDone.id);

    const msg = db.prepare('SELECT id, dialogue_session_id, content FROM dialogue_messages').get() as {
      id: string;
      dialogue_session_id: string;
      content: string;
    };
    expect(isUuidV7(msg.id)).toBe(true);
    expect(msg.dialogue_session_id).toBe(dLive.id);
    expect(msg.content).toBe('Olá guarda');

    db.close();
  });

  it('v12 → v13: adiciona shared_context e narrative_page_parts preservando páginas existentes como simples', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronicler-mig-'));
    const file = path.join(dir, 'chronicler.db');
    const raw = new Database(file);
    raw.pragma('foreign_keys = ON');
    raw.exec(SCHEMA_V3_SQL);
    for (const m of MIGRATIONS.filter((x) => x.version <= 12)) m.up(raw);
    raw.pragma('user_version = 12');
    raw.exec(`
      INSERT INTO sessions (id, title, system_rules, world_context) VALUES ('s1', 'Crônica V12', 'r', 'w');
      INSERT INTO narrative_pages (id, session_id, order_index, player_instruction, generated_text) VALUES
        ('p1', 's1', 1, 'Prompt antigo', 'Prosa existente na v12.');
    `);
    raw.close();

    const db = openDatabase(file);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(fs.existsSync(`${file}.v12.bak`)).toBe(true);
    const page = db
      .prepare(
        `SELECT id, generated_text, shared_context,
                (SELECT COUNT(*) FROM narrative_page_parts WHERE page_id = narrative_pages.id) AS parts_count
         FROM narrative_pages WHERE id = 'p1'`,
      )
      .get();
    expect(page).toEqual({
      id: 'p1',
      generated_text: 'Prosa existente na v12.',
      shared_context: '',
      parts_count: 0,
    });
    // Verifica que narrative_page_parts aceita inserção e apaga em CASCADE ao remover a página
    db.prepare(
      `INSERT INTO narrative_page_parts (id, page_id, part_index, title, prompt, generated_text)
       VALUES ('pt1', 'p1', 1, 'Parte 1', 'Sub 1', 'Texto 1')`,
    ).run();
    db.prepare("DELETE FROM narrative_pages WHERE id = 'p1'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM narrative_page_parts').get()).toEqual({ n: 0 });
    db.close();
  });

  it('copia o banco antes de migrar (arquivo .v3.bak, íntegro e ainda na versão 3)', () => {
    const file = bancoV3();
    openDatabase(file).close();
    const backup = `${file}.v3.bak`;
    expect(fs.existsSync(backup)).toBe(true);
    const old = new Database(backup, { readonly: true });
    expect(old.pragma('user_version', { simple: true })).toBe(3);
    expect(old.prepare('SELECT COUNT(*) AS n FROM dialogue_sessions').get()).toEqual({ n: 2 });
    old.close();
  });

  it('abrir de novo um banco já migrado não faz nada (sem novo backup)', () => {
    const file = bancoV3();
    openDatabase(file).close();
    fs.rmSync(`${file}.v3.bak`);
    const db = openDatabase(file);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(fs.existsSync(`${file}.v3.bak`)).toBe(false);
  });

  it('banco novo nasce na versão atual e sem backup', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronicler-mig-'));
    const file = path.join(dir, 'novo.db');
    const db = openDatabase(file);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.bak'))).toEqual([]);
  });

  it('falha na migração desfaz tudo (versão e schema intactos) e explica o erro', () => {
    const file = bancoV3();
    const raw = new Database(file);
    raw.exec('ALTER TABLE dialogue_sessions ADD COLUMN redo_page_id TEXT'); // conflito: a migração tentará criá-la
    raw.close();
    expect(() => openDatabase(file)).toThrow(/Falha ao migrar o banco para a versão 4/);
    const check = new Database(file);
    expect(check.pragma('user_version', { simple: true })).toBe(3);
    const cols = (check.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).not.toContain('tts_auto_dialogue'); // o ALTER anterior foi revertido junto
    check.close();
  });

  it('recusa versões anteriores à primeira migrável, com instrução clara', () => {
    for (const v of [1, 2]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronicler-mig-'));
      const file = path.join(dir, 'velho.db');
      const raw = new Database(file);
      raw.pragma(`user_version = ${v}`);
      raw.close();
      expect(() => openDatabase(file)).toThrow(new RegExp(`versão ${MIN_MIGRATABLE_VERSION}.*Apague`));
    }
  });
});
