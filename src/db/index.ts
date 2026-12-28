import { openDatabase, type Db } from './connection.js';
import { ArchivesRepository } from './repositories/archives.js';
import { AudioRepository } from './repositories/audio.js';
import { PagesRepository } from './repositories/pages.js';
import { PendingWorkRepository } from './repositories/pendingWork.js';
import { DialoguesRepository } from './repositories/dialogues.js';
import { SessionsRepository } from './repositories/sessions.js';
import { SettingsRepository } from './repositories/settings.js';
import { ShareCoversRepository } from './repositories/shareCovers.js';

export interface Repositories {
  db: Db;
  settings: SettingsRepository;
  sessions: SessionsRepository;
  pages: PagesRepository;
  archives: ArchivesRepository;
  dialogues: DialoguesRepository;
  audio: AudioRepository;
  shareCovers: ShareCoversRepository;
  pendingWork: PendingWorkRepository;
  /** Executa `fn` numa transação SQLite (rollback automático se lançar exceção). */
  transaction<T>(fn: () => T): T;
}

export function createRepositories(db: Db): Repositories {
  return {
    db,
    settings: new SettingsRepository(db),
    sessions: new SessionsRepository(db),
    pages: new PagesRepository(db),
    archives: new ArchivesRepository(db),
    dialogues: new DialoguesRepository(db),
    audio: new AudioRepository(db),
    shareCovers: new ShareCoversRepository(db),
    pendingWork: new PendingWorkRepository(db),
    transaction: <T>(fn: () => T): T => db.transaction(fn)(),
  };
}

export function openRepositories(databasePath: string): Repositories {
  return createRepositories(openDatabase(databasePath));
}

export * from './types.js';
