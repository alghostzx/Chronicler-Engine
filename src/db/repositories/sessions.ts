import type { Db } from '../connection.js';
import type { Session } from '../types.js';
import { uuidv7 } from '../uuidv7.js';

export interface CreateSessionInput {
  title: string;
  system_rules: string;
  world_context: string;
  active_theme?: string;
  token_limit?: number;
  model?: string | null;
  tts_auto?: boolean | null;
}

export type UpdateSessionInput = Partial<
  Pick<Session, 'title' | 'system_rules' | 'world_context' | 'active_theme' | 'token_limit' | 'model' | 'tts_auto'>
>;

const UPDATABLE: (keyof UpdateSessionInput)[] = [
  'title',
  'system_rules',
  'world_context',
  'active_theme',
  'token_limit',
  'model',
  'tts_auto',
];

type SessionRow = Omit<Session, 'tts_auto' | 'share_enabled'> & {
  tts_auto: number | null;
  share_enabled: number;
};

const toFlag = (value: number | null | undefined): boolean | null => (value === null || value === undefined ? null : value !== 0);

const toSession = (row: SessionRow): Session => ({
  ...row,
  tts_auto: toFlag(row.tts_auto),
  share_enabled: row.share_enabled === 1,
});

const toColumn = (value: unknown): string | number | null => {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value as string | number | null;
};

export class SessionsRepository {
  constructor(private readonly db: Db) {}

  create(input: CreateSessionInput): Session {
    const id = uuidv7();
    this.db
      .prepare(
        `INSERT INTO sessions (id, title, system_rules, world_context, active_theme, token_limit, model, tts_auto)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.system_rules,
        input.world_context,
        input.active_theme ?? 'medieval',
        input.token_limit ?? 1_000_000,
        input.model ?? null,
        toColumn(input.tts_auto ?? null),
      );
    return this.get(id)!;
  }

  get(id: string): Session | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
    return row && toSession(row);
  }

  list(): Session[] {
    return (
      this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC, created_at DESC').all() as SessionRow[]
    ).map(toSession);
  }

  update(id: string, patch: UpdateSessionInput): Session | undefined {
    const keys = UPDATABLE.filter((k) => patch[k] !== undefined);
    if (keys.length > 0) {
      const sets = keys.map((k) => `${k} = ?`).join(', ');
      this.db
        .prepare(`UPDATE sessions SET ${sets}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(...keys.map((k) => toColumn(patch[k])), id);
    }
    return this.get(id);
  }

  /** Ativa o compartilhamento por permalink de forma irreversível (nunca desliga para não quebrar links). */
  enableShare(id: string): Session | undefined {
    this.db
      .prepare('UPDATE sessions SET share_enabled = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(id);
    return this.get(id);
  }

  /** Salva (ou limpa, quando `""`) o rascunho de prompt de página nova sem alterar `updated_at` da lista de crônicas. */
  setDraftPrompt(id: string, draftPrompt: string, updatedAt = Date.now()): Session | undefined {
    this.db
      .prepare('UPDATE sessions SET draft_prompt = ?, draft_updated_at = ? WHERE id = ?')
      .run(draftPrompt, updatedAt, id);
    return this.get(id);
  }

  touch(id: string): void {
    this.db.prepare('UPDATE sessions SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id).changes > 0;
  }
}
