import type { Db } from '../connection.js';
import type { ChronicleArchive } from '../types.js';
import { uuidv7 } from '../uuidv7.js';

export class ArchivesRepository {
  constructor(private readonly db: Db) {}

  /** Cria o próximo volume da crônica (numeração incremental por sessão). */
  create(
    sessionId: string,
    input: { title?: string; summary_text: string; covered_page_start_index: number; covered_page_end_index: number },
  ): ChronicleArchive {
    const id = uuidv7();
    const row = this.db
      .prepare('SELECT COALESCE(MAX(volume_number), 0) AS max FROM chronicle_archives WHERE session_id = ?')
      .get(sessionId) as { max: number };
    const title = (input.title ?? '').trim();
    this.db
      .prepare(
        `INSERT INTO chronicle_archives
           (id, session_id, volume_number, summary_text, covered_page_start_index, covered_page_end_index, title)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        sessionId,
        row.max + 1,
        input.summary_text,
        input.covered_page_start_index,
        input.covered_page_end_index,
        title,
      );
    return this.db.prepare('SELECT * FROM chronicle_archives WHERE id = ?').get(id) as ChronicleArchive;
  }

  /** Atualiza o título e/ou a sinopse de um volume existente. */
  update(id: string, patch: { title?: string; summary_text?: string }): ChronicleArchive | undefined {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (patch.title !== undefined) {
      sets.push('title = ?');
      values.push(patch.title.trim());
    }
    if (patch.summary_text !== undefined) {
      sets.push('summary_text = ?');
      values.push(patch.summary_text.trim());
    }
    if (sets.length === 0) return this.get(id);
    values.push(id);
    const res = this.db.prepare(`UPDATE chronicle_archives SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    if (res.changes === 0) return undefined;
    return this.get(id);
  }

  get(id: string): ChronicleArchive | undefined {
    return this.db.prepare('SELECT * FROM chronicle_archives WHERE id = ?').get(id) as ChronicleArchive | undefined;
  }

  list(sessionId: string): ChronicleArchive[] {
    return this.db
      .prepare('SELECT * FROM chronicle_archives WHERE session_id = ? ORDER BY volume_number ASC')
      .all(sessionId) as ChronicleArchive[];
  }
}
