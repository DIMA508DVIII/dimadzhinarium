// ===================================================================
//  db.mjs — открытие SQLite (node:sqlite) и применение schema.sql.
// ===================================================================
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCHEMA_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'schema.sql');

// Колонки, добавленные после первых версий схемы (для уже созданных БД).
const GAMES_MIGRATIONS = [
  ['phase', "TEXT NOT NULL DEFAULT 'question'"],
  ['question_time_ms', 'INTEGER NOT NULL DEFAULT 60000'],
  ['reveal_ms', 'INTEGER NOT NULL DEFAULT 8000'],
  ['deadline_at_ms', 'INTEGER'],
  ['phase_started_at_ms', 'INTEGER'],
];

function migrate(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(games)').all().map((c) => c.name));
  for (const [name, ddl] of GAMES_MIGRATIONS) {
    if (!cols.has(name)) db.exec(`ALTER TABLE games ADD COLUMN ${name} ${ddl}`);
  }
}

/** Открыть БД (':memory:' или файл) и применить схему (CREATE IF NOT EXISTS + миграции). */
export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'));
  migrate(db);
  return db;
}
