import type { Db } from '../connection.js';
import type {
  PendingWorkEntry,
  PendingWorkKind,
  PendingWorkMap,
  PendingWorkPayloadMap,
} from '../types.js';

interface PendingWorkRow {
  session_id: string;
  kind: PendingWorkKind;
  payload: string;
  updated_at: number;
}

export class PendingWorkRepository {
  constructor(private readonly db: Db) {}

  get<K extends PendingWorkKind>(sessionId: string, kind: K): PendingWorkEntry<K> | undefined {
    const row = this.db
      .prepare('SELECT session_id, kind, payload, updated_at FROM session_pending_work WHERE session_id = ? AND kind = ?')
      .get(sessionId, kind) as PendingWorkRow | undefined;
    if (!row) return undefined;
    try {
      return {
        kind: row.kind as K,
        payload: JSON.parse(row.payload) as PendingWorkPayloadMap[K],
        updated_at: row.updated_at,
      };
    } catch {
      return undefined;
    }
  }

  listMap(sessionId: string): PendingWorkMap {
    const rows = this.db
      .prepare('SELECT session_id, kind, payload, updated_at FROM session_pending_work WHERE session_id = ?')
      .all(sessionId) as PendingWorkRow[];
    const result: PendingWorkMap = {};
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload);
        if (row.kind === 'composed') {
          result.composed = { kind: 'composed', payload: parsed, updated_at: row.updated_at };
        } else if (row.kind === 'decompose') {
          result.decompose = { kind: 'decompose', payload: parsed, updated_at: row.updated_at };
        } else if (row.kind === 'compaction') {
          result.compaction = { kind: 'compaction', payload: parsed, updated_at: row.updated_at };
        } else if (row.kind === 'npc_brain') {
          result.npc_brain = { kind: 'npc_brain', payload: parsed, updated_at: row.updated_at };
        }
      } catch {
        // Ignora entrada corrompida isoladamente
      }
    }
    return result;
  }

  upsert<K extends PendingWorkKind>(
    sessionId: string,
    kind: K,
    payload: PendingWorkPayloadMap[K],
    updatedAt = Date.now(),
  ): PendingWorkEntry<K> {
    this.db
      .prepare(
        `INSERT INTO session_pending_work (session_id, kind, payload, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, kind) DO UPDATE SET
           payload = excluded.payload,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, kind, JSON.stringify(payload), updatedAt);
    return { kind, payload, updated_at: updatedAt };
  }

  delete(sessionId: string, kind: PendingWorkKind): boolean {
    return (
      this.db
        .prepare('DELETE FROM session_pending_work WHERE session_id = ? AND kind = ?')
        .run(sessionId, kind).changes > 0
    );
  }

  deleteAll(sessionId: string): number {
    return this.db.prepare('DELETE FROM session_pending_work WHERE session_id = ?').run(sessionId).changes;
  }
}
