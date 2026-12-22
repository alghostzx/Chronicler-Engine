import type { Db } from '../connection.js';
import type { ArchivedPageSummary, Page, PageKind, PagePart } from '../types.js';
import { uuidv7 } from '../uuidv7.js';

type PageRow = Omit<Page, 'is_archived' | 'raw_dialogue'> & {
  is_archived: number | null;
  raw_dialogue: number;
};

const SELECT_PAGE = `SELECT p.*, (SELECT COUNT(*) FROM narrative_page_parts pp WHERE pp.page_id = p.id) AS parts_count FROM narrative_pages p`;

const toPage = (row: PageRow): Page => ({
  ...row,
  is_archived: Boolean(row.is_archived),
  raw_dialogue: Boolean(row.raw_dialogue),
  shared_context: row.shared_context ?? '',
  parts_count: Number(row.parts_count ?? 0),
});

export interface AppendPageInput {
  player_instruction: string | null;
  generated_text: string;
  model_identifier?: string | null;
  /** Padrão `narrative`. Páginas de diálogo guardam a transcrição e o nome do NPC. */
  kind?: PageKind;
  npc_name?: string | null;
  /** Página de diálogo com a transcrição crua (ainda não narrada). */
  raw_dialogue?: boolean;
  /** Contexto compartilhado de página composta (vazio para páginas normais). */
  shared_context?: string;
}

export interface PagePartInput {
  title?: string;
  prompt: string;
  generated_text: string;
}

export class PagesRepository {
  constructor(private readonly db: Db) {}

  /**
   * Acrescenta uma página ao fim da sessão. O `order_index` considera também as páginas
   * arquivadas, de modo que os índices nunca são reutilizados após uma compactação.
   */
  append(sessionId: string, input: AppendPageInput): Page {
    const id = uuidv7();
    const row = this.db
      .prepare('SELECT COALESCE(MAX(order_index), 0) AS max FROM narrative_pages WHERE session_id = ?')
      .get(sessionId) as { max: number };
    this.db
      .prepare(
        `INSERT INTO narrative_pages (id, session_id, order_index, player_instruction, generated_text, model_identifier, kind, npc_name, raw_dialogue, shared_context)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        sessionId,
        row.max + 1,
        input.player_instruction,
        input.generated_text,
        input.model_identifier ?? null,
        input.kind ?? 'narrative',
        input.npc_name ?? null,
        input.raw_dialogue ? 1 : 0,
        input.shared_context ?? '',
      );
    return this.get(id)!;
  }

  get(id: string): Page | undefined {
    const row = this.db.prepare(`${SELECT_PAGE} WHERE p.id = ?`).get(id) as PageRow | undefined;
    return row && toPage(row);
  }

  /** Páginas ativas (não arquivadas) em ordem cronológica — o corpus enviado ao Gemini. */
  listActive(sessionId: string): Page[] {
    return (
      this.db
        .prepare(`${SELECT_PAGE} WHERE p.session_id = ? AND p.is_archived = FALSE ORDER BY p.order_index ASC`)
        .all(sessionId) as PageRow[]
    ).map(toPage);
  }

  listAll(sessionId: string): Page[] {
    return (
      this.db
        .prepare(`${SELECT_PAGE} WHERE p.session_id = ? ORDER BY p.order_index ASC`)
        .all(sessionId) as PageRow[]
    ).map(toPage);
  }

  /**
   * Páginas já consumidas por um volume (arquivadas) com `order_index` entre `from` e `to`, em ordem.
   * Continuam existindo para leitura e exportação, mas ficam fora do contexto da IA.
   */
  listArchivedRange(sessionId: string, from: number, to: number): Page[] {
    return (
      this.db
        .prepare(
          `${SELECT_PAGE}
           WHERE p.session_id = ? AND p.is_archived = TRUE AND p.order_index BETWEEN ? AND ?
           ORDER BY p.order_index ASC`,
        )
        .all(sessionId, from, to) as PageRow[]
    ).map(toPage);
  }

  /** Metadados leves das páginas arquivadas da sessão (para o índice de páginas, sem o texto da prosa). */
  listArchivedIndex(sessionId: string): ArchivedPageSummary[] {
    const rows = this.db
      .prepare(
        `SELECT id, order_index, kind, npc_name, generated_text
         FROM narrative_pages
         WHERE session_id = ? AND is_archived = TRUE
         ORDER BY order_index ASC`,
      )
      .all(sessionId) as { id: string; order_index: number; kind: PageKind; npc_name: string | null; generated_text: string }[];
    return rows.map((r) => {
      const trimmed = r.generated_text.trim();
      return {
        id: r.id,
        order_index: r.order_index,
        kind: r.kind,
        npc_name: r.npc_name,
        word_count: trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length,
        char_count: r.generated_text.length,
      };
    });
  }

  /** Última página ativa da sessão, se houver. */
  last(sessionId: string): Page | undefined {
    const row = this.db
      .prepare(`${SELECT_PAGE} WHERE p.session_id = ? AND p.is_archived = FALSE ORDER BY p.order_index DESC LIMIT 1`)
      .get(sessionId) as PageRow | undefined;
    return row && toPage(row);
  }

  /** Edição manual: altera só o texto, preservando páginas posteriores (docs/narrador.md#edição-direta-na-unha). */
  updateText(id: string, generatedText: string): Page | undefined {
    this.db
      .prepare('UPDATE narrative_pages SET generated_text = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(generatedText, id);
    return this.get(id);
  }

  /**
   * Substitui instrução, texto e modelo de uma página (resultado de uma regeneração por IA).
   * `raw_dialogue`, se informado, atualiza a marca de transcrição crua (páginas de diálogo).
   */
  replaceGeneration(
    id: string,
    input: {
      player_instruction: string | null;
      generated_text: string;
      model_identifier?: string | null;
      raw_dialogue?: boolean;
      npc_name?: string | null;
      shared_context?: string;
    },
  ): Page | undefined {
    this.db
      .prepare(
        `UPDATE narrative_pages
         SET player_instruction = ?, generated_text = ?, model_identifier = ?,
             raw_dialogue = COALESCE(?, raw_dialogue),
             npc_name = COALESCE(?, npc_name),
             shared_context = COALESCE(?, shared_context),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
      )
      .run(
        input.player_instruction,
        input.generated_text,
        input.model_identifier ?? null,
        input.raw_dialogue === undefined ? null : input.raw_dialogue ? 1 : 0,
        input.npc_name ?? null,
        input.shared_context ?? null,
        id,
      );
    return this.get(id);
  }

  /** Lista as sub-partes de uma página composta em ordem (`part_index ASC`). */
  listParts(pageId: string): PagePart[] {
    return this.db
      .prepare('SELECT * FROM narrative_page_parts WHERE page_id = ? ORDER BY part_index ASC')
      .all(pageId) as PagePart[];
  }

  /** Substitui integralmente as sub-partes e o `shared_context` de uma página composta. */
  replaceParts(pageId: string, sharedContext: string, parts: PagePartInput[]): PagePart[] {
    this.db.prepare('DELETE FROM narrative_page_parts WHERE page_id = ?').run(pageId);
    this.db
      .prepare('UPDATE narrative_pages SET shared_context = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(sharedContext, pageId);
    const insert = this.db.prepare(
      `INSERT INTO narrative_page_parts (id, page_id, part_index, title, prompt, generated_text)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      insert.run(uuidv7(), pageId, i + 1, (part.title ?? '').trim(), part.prompt.trim(), part.generated_text.trim());
    }
    return this.listParts(pageId);
  }

  /** Remove todas as sub-partes e limpa `shared_context` (ex.: quando uma página composta vira página normal). */
  clearParts(pageId: string): void {
    this.db.prepare('DELETE FROM narrative_page_parts WHERE page_id = ?').run(pageId);
    this.db
      .prepare("UPDATE narrative_pages SET shared_context = '', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(pageId);
  }

  /**
   * Atualiza o texto de uma ou mais sub-partes e reconstrói `narrative_pages.generated_text`
   * concatenando todas as partes da página com `\n\n`.
   */
  updatePartTexts(
    pageId: string,
    updates: { id: string; generated_text: string }[],
  ): { page: Page; parts: PagePart[] } | undefined {
    const existing = this.listParts(pageId);
    if (existing.length === 0) return undefined;
    const byId = new Set(existing.map((p) => p.id));
    for (const u of updates) {
      if (!byId.has(u.id)) return undefined;
    }
    const stmt = this.db.prepare(
      'UPDATE narrative_page_parts SET generated_text = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND page_id = ?',
    );
    for (const u of updates) {
      stmt.run(u.generated_text.trim(), u.id, pageId);
    }
    const parts = this.listParts(pageId);
    const combined = parts
      .map((p) => p.generated_text.trim())
      .filter((t) => t.length > 0)
      .join('\n\n');
    const page = this.updateText(pageId, combined)!;
    return { page, parts };
  }

  /** Remove todas as páginas com `order_index` maior que o informado (docs/narrador.md#regeneração-com-truncamento). */
  deleteAfter(sessionId: string, orderIndex: number): number {
    return this.db
      .prepare('DELETE FROM narrative_pages WHERE session_id = ? AND order_index > ?')
      .run(sessionId, orderIndex).changes;
  }

  /** Marca como arquivadas as páginas ativas com `order_index` entre `from` e `to` (inclusive). */
  archiveRange(sessionId: string, from: number, to: number): number {
    return this.db
      .prepare(
        `UPDATE narrative_pages SET is_archived = TRUE, updated_at = CURRENT_TIMESTAMP
         WHERE session_id = ? AND order_index BETWEEN ? AND ? AND is_archived = FALSE`,
      )
      .run(sessionId, from, to).changes;
  }
}
