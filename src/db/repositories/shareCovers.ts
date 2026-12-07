import type { Db } from '../connection.js';

export interface ShareCoverRecord {
  cache_key: string;
  session_id: string;
  theme: string;
  fingerprint: string;
  png: Buffer;
  created_at: string;
}

/**
 * Cache persistido em SQLite das capas PNG (800×1200) geradas para permalinks de página e EPUBs de volume.
 * A chave `cache_key` é `p:<pageId>` ou `v:<archiveId>`; `fingerprint` inclui tema, título e metadados,
 * garantindo re-geração automática quando o tema ou o título mudar e remoção em cascata com a sessão.
 */
export class ShareCoversRepository {
  constructor(private readonly db: Db) {}

  get(cacheKey: string, fingerprint: string): Buffer | undefined {
    const row = this.db
      .prepare('SELECT png FROM share_covers WHERE cache_key = ? AND fingerprint = ?')
      .get(cacheKey, fingerprint) as { png: Buffer } | undefined;
    return row?.png;
  }

  save(input: { cacheKey: string; sessionId: string; theme: string; fingerprint: string; png: Buffer }): void {
    this.db
      .prepare(
        `INSERT INTO share_covers (cache_key, session_id, theme, fingerprint, png)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           session_id = excluded.session_id,
           theme = excluded.theme,
           fingerprint = excluded.fingerprint,
           png = excluded.png,
           created_at = CURRENT_TIMESTAMP`,
      )
      .run(input.cacheKey, input.sessionId, input.theme, input.fingerprint, input.png);
  }

  deleteBySession(sessionId: string): number {
    return this.db.prepare('DELETE FROM share_covers WHERE session_id = ?').run(sessionId).changes;
  }

  delete(cacheKey: string): number {
    return this.db.prepare('DELETE FROM share_covers WHERE cache_key = ?').run(cacheKey).changes;
  }
}
