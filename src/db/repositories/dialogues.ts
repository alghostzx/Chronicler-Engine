import type { Db } from '../connection.js';
import { mergeNpcStats } from '../../stats.js';
import type { DialogueMessage, DialogueParticipant, DialogueSession } from '../types.js';
import { uuidv7 } from '../uuidv7.js';

export class DialogueActiveError extends Error {
  constructor(sessionId: string) {
    super(`A sessão ${sessionId} já possui um diálogo ativo.`);
    this.name = 'DialogueActiveError';
  }
}

export interface NewDialogueParticipant {
  npc_name: string;
  dynamic_system_prompt: string;
}

/** Formata a lista de nomes dos NPCs para cabeçalhos e selos (ex.: "Elena", "Elena e Guarda", "A, B e C"). */
export function formatParticipantsNames(names: string[]): string {
  const clean = names.map((n) => n.trim()).filter((n) => n.length > 0);
  if (clean.length === 0) return '';
  if (clean.length === 1) return clean[0]!;
  if (clean.length === 2) return `${clean[0]!} e ${clean[1]!}`;
  return `${clean.slice(0, -1).join(', ')} e ${clean.at(-1)!}`;
}

export class DialoguesRepository {
  constructor(private readonly db: Db) {}

  /**
   * Cria um diálogo ativo. Falha com `DialogueActiveError` se a sessão já tiver um (docs/modo-dialogo.md#ativação).
   * `redoPageId`: página de diálogo que este diálogo vai substituir ao ser encerrado.
   * `participants`: lista inicial de NPCs (se omitida, cria 1 participante com `npcName` e `dynamicSystemPrompt`).
   */
  create(
    sessionId: string,
    npcName: string,
    dynamicSystemPrompt: string,
    opts: {
      playerName?: string | null;
      redoPageId?: string | null;
      participants?: NewDialogueParticipant[];
    } = {},
  ): DialogueSession {
    const id = uuidv7();
    const list =
      opts.participants && opts.participants.length > 0
        ? opts.participants
        : [{ npc_name: npcName, dynamic_system_prompt: dynamicSystemPrompt }];
    const summaryName = formatParticipantsNames(list.map((p) => p.npc_name)) || npcName;
    const firstPrompt = list[0]?.dynamic_system_prompt ?? dynamicSystemPrompt;

    try {
      this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO dialogue_sessions (id, session_id, npc_name, dynamic_system_prompt, player_name, redo_page_id)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(id, sessionId, summaryName, firstPrompt, opts.playerName ?? null, opts.redoPageId ?? null);

        const ins = this.db.prepare(
          `INSERT INTO dialogue_participants (id, dialogue_session_id, order_index, npc_name, dynamic_system_prompt)
           VALUES (?, ?, ?, ?, ?)`,
        );
        list.forEach((p, idx) => {
          ins.run(uuidv7(), id, idx + 1, p.npc_name, p.dynamic_system_prompt);
        });
      })();
    } catch (err) {
      if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new DialogueActiveError(sessionId);
      }
      throw err;
    }
    return this.get(id)!;
  }

  get(id: string): DialogueSession | undefined {
    return this.db.prepare('SELECT * FROM dialogue_sessions WHERE id = ?').get(id) as DialogueSession | undefined;
  }

  getActive(sessionId: string): DialogueSession | undefined {
    return this.db
      .prepare(`SELECT * FROM dialogue_sessions WHERE session_id = ? AND status = 'active'`)
      .get(sessionId) as DialogueSession | undefined;
  }

  /** Diálogo concluído que gerou a página (guarda a persona dos NPCs, necessária para refazê-lo). */
  getByPage(pageId: string): DialogueSession | undefined {
    return this.db.prepare('SELECT * FROM dialogue_sessions WHERE page_id = ?').get(pageId) as DialogueSession | undefined;
  }

  /** Retorna o último `player_name` não vazio usado em algum diálogo da sessão (ou `null`). */
  lastPlayerName(sessionId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT player_name FROM dialogue_sessions
         WHERE session_id = ? AND player_name IS NOT NULL AND TRIM(player_name) != ''
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(sessionId) as { player_name: string } | undefined;
    return row?.player_name ?? null;
  }

  /** Atualiza o nome do protagonista (`player_name`) do diálogo. */
  setPlayerName(dialogueSessionId: string, playerName: string | null): void {
    this.db.prepare('UPDATE dialogue_sessions SET player_name = ? WHERE id = ?').run(playerName, dialogueSessionId);
  }

  /** Lista os NPCs participantes do diálogo em ordem de turno. */
  listParticipants(dialogueSessionId: string): DialogueParticipant[] {
    return this.db
      .prepare(
        'SELECT * FROM dialogue_participants WHERE dialogue_session_id = ? ORDER BY order_index ASC, rowid ASC',
      )
      .all(dialogueSessionId) as DialogueParticipant[];
  }

  getParticipant(participantId: string): DialogueParticipant | undefined {
    return this.db
      .prepare('SELECT * FROM dialogue_participants WHERE id = ?')
      .get(participantId) as DialogueParticipant | undefined;
  }

  addParticipant(dialogueSessionId: string, npcName: string, dynamicSystemPrompt: string): DialogueParticipant {
    const id = uuidv7();
    this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT COALESCE(MAX(order_index), 0) AS max_idx FROM dialogue_participants WHERE dialogue_session_id = ?')
        .get(dialogueSessionId) as { max_idx: number };
      this.db
        .prepare(
          `INSERT INTO dialogue_participants (id, dialogue_session_id, order_index, npc_name, dynamic_system_prompt)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, dialogueSessionId, row.max_idx + 1, npcName, dynamicSystemPrompt);
      this.syncSessionSummary(dialogueSessionId);
    })();
    return this.getParticipant(id)!;
  }

  updateParticipant(
    participantId: string,
    patch: { npc_name?: string; dynamic_system_prompt?: string },
  ): DialogueParticipant | undefined {
    const current = this.getParticipant(participantId);
    if (!current) return undefined;
    const nextName = patch.npc_name !== undefined ? patch.npc_name : current.npc_name;
    const nextPrompt =
      patch.dynamic_system_prompt !== undefined ? patch.dynamic_system_prompt : current.dynamic_system_prompt;
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE dialogue_participants SET npc_name = ?, dynamic_system_prompt = ? WHERE id = ?')
        .run(nextName, nextPrompt, participantId);
      if (nextName !== current.npc_name) {
        this.db
          .prepare(
            `UPDATE dialogue_messages SET speaker_name = ?
             WHERE dialogue_session_id = ? AND sender = 'npc' AND speaker_name = ?`,
          )
          .run(nextName, current.dialogue_session_id, current.npc_name);
      }
      this.syncSessionSummary(current.dialogue_session_id);
    })();
    return this.getParticipant(participantId);
  }

  removeParticipant(participantId: string): boolean {
    const current = this.getParticipant(participantId);
    if (!current) return false;
    let removed = false;
    this.db.transaction(() => {
      removed = this.db.prepare('DELETE FROM dialogue_participants WHERE id = ?').run(participantId).changes > 0;
      if (removed) {
        this.db
          .prepare(
            `UPDATE dialogue_sessions
                SET pending_participant_id = NULL, pending_pass_turn = 0
              WHERE id = ? AND pending_participant_id = ?`,
          )
          .run(current.dialogue_session_id, participantId);
        this.syncSessionSummary(current.dialogue_session_id);
      }
    })();
    return removed;
  }

  /** Registra ou limpa o participante cujo turno falhou e aguarda "Tentar novamente". */
  setPendingTurn(dialogueSessionId: string, participantId: string | null, passTurn = false): void {
    this.db
      .prepare('UPDATE dialogue_sessions SET pending_participant_id = ?, pending_pass_turn = ? WHERE id = ?')
      .run(participantId, passTurn ? 1 : 0, dialogueSessionId);
  }

  /** Substitui todos os participantes do diálogo (usado ao preparar/gerar os cérebros iniciais da cena). */
  replaceParticipants(dialogueSessionId: string, participants: NewDialogueParticipant[]): DialogueParticipant[] {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM dialogue_participants WHERE dialogue_session_id = ?').run(dialogueSessionId);
      const ins = this.db.prepare(
        `INSERT INTO dialogue_participants (id, dialogue_session_id, order_index, npc_name, dynamic_system_prompt)
         VALUES (?, ?, ?, ?, ?)`,
      );
      participants.forEach((p, idx) => {
        ins.run(uuidv7(), dialogueSessionId, idx + 1, p.npc_name, p.dynamic_system_prompt);
      });
      this.syncSessionSummary(dialogueSessionId);
    })();
    return this.listParticipants(dialogueSessionId);
  }

  private syncSessionSummary(dialogueSessionId: string): void {
    const list = this.listParticipants(dialogueSessionId);
    if (list.length === 0) return;
    const summaryName = formatParticipantsNames(list.map((p) => p.npc_name));
    const firstPrompt = list[0]!.dynamic_system_prompt;
    this.db
      .prepare('UPDATE dialogue_sessions SET npc_name = ?, dynamic_system_prompt = ? WHERE id = ?')
      .run(summaryName, firstPrompt, dialogueSessionId);
  }

  /**
   * Encerra o diálogo e o liga à página que ele gerou. As mensagens são apagadas: a partir daqui o
   * texto da página (editável) é a fonte da verdade.
   */
  conclude(id: string, pageId: string): void {
    this.db
      .prepare(
        `UPDATE dialogue_sessions
            SET status = 'concluded',
                page_id = ?,
                redo_page_id = NULL,
                pending_participant_id = NULL,
                pending_pass_turn = 0
          WHERE id = ?`,
      )
      .run(pageId, id);
    this.db.prepare('DELETE FROM dialogue_messages WHERE dialogue_session_id = ?').run(id);
  }

  /** Remove o diálogo concluído de uma página (ao ser substituído por um refeito). */
  deleteByPage(pageId: string): boolean {
    return this.db.prepare('DELETE FROM dialogue_sessions WHERE page_id = ?').run(pageId).changes > 0;
  }

  /** Remove o diálogo e suas mensagens (cascata). Usado no cancelamento. */
  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM dialogue_sessions WHERE id = ?').run(id).changes > 0;
  }

  addMessage(
    dialogueSessionId: string,
    sender: 'player' | 'npc',
    content: string,
    speakerName?: string | null,
  ): DialogueMessage {
    const id = uuidv7();
    let resolvedSpeaker: string | null = null;
    if (sender === 'npc') {
      resolvedSpeaker =
        speakerName ??
        this.listParticipants(dialogueSessionId)[0]?.npc_name ??
        this.get(dialogueSessionId)?.npc_name ??
        null;
    }
    this.db
      .prepare(
        `INSERT INTO dialogue_messages (id, dialogue_session_id, sender, content, speaker_name) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, dialogueSessionId, sender, content, resolvedSpeaker);
    return this.db.prepare('SELECT * FROM dialogue_messages WHERE id = ?').get(id) as DialogueMessage;
  }

  /** Mensagens em ordem de inserção (rowid desempata mensagens no mesmo segundo). */
  listMessages(dialogueSessionId: string): DialogueMessage[] {
    return this.db
      .prepare('SELECT * FROM dialogue_messages WHERE dialogue_session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(dialogueSessionId) as DialogueMessage[];
  }

  /** Mapa `page_id -> nomes dos NPCs participantes` de todos os diálogos concluídos da sessão. */
  listParticipantsBySessionPages(sessionId: string): Map<string, string[]> {
    const rows = this.db
      .prepare(
        `SELECT ds.page_id, dp.npc_name
         FROM dialogue_sessions ds
         JOIN dialogue_participants dp ON dp.dialogue_session_id = ds.id
         WHERE ds.session_id = ? AND ds.page_id IS NOT NULL
         ORDER BY dp.order_index ASC`,
      )
      .all(sessionId) as { page_id: string; npc_name: string }[];
    const map = new Map<string, string[]>();
    for (const r of rows) {
      const list = map.get(r.page_id) ?? [];
      list.push(r.npc_name);
      map.set(r.page_id, list);
    }
    return map;
  }

  /** Lista os nomes canônicos de NPCs já usados em diálogos da sessão (ordenados por frequência). */
  listKnownNpcNames(sessionId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT dp.npc_name AS name, COUNT(*) AS dialogues
         FROM dialogue_participants dp
         JOIN dialogue_sessions ds ON ds.id = dp.dialogue_session_id
         WHERE ds.session_id = ? AND TRIM(dp.npc_name) != ''
         GROUP BY dp.npc_name`,
      )
      .all(sessionId) as { name: string; dialogues: number }[];
    return mergeNpcStats(rows.map((r) => ({ name: r.name, dialogues: r.dialogues, words: 0 }))).map((n) => n.name);
  }
}
