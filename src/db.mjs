// ===================================================================
//  db.mjs — открытие SQLite (node:sqlite) и применение schema.sql.
// ===================================================================
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCHEMA_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'schema.sql');

// Колонки, добавленные после первых версий схемы (для уже созданных БД).
// [таблица, колонка, DDL для ALTER TABLE ADD COLUMN]
const MIGRATIONS = [
  ['games', 'phase', "TEXT NOT NULL DEFAULT 'question'"],
  ['games', 'question_time_ms', 'INTEGER NOT NULL DEFAULT 60000'],
  ['games', 'reveal_ms', 'INTEGER NOT NULL DEFAULT 8000'],
  ['games', 'deadline_at_ms', 'INTEGER'],
  ['games', 'phase_started_at_ms', 'INTEGER'],
  ['games', 'paused_at_ms', 'INTEGER'],
  ['games', 'pause_remaining_ms', 'INTEGER'],
  ['teams', 'token', 'TEXT'],
  ['teams', 'created_at', 'TEXT'],
  ['questions', 'submitted_at', 'TEXT'],
  ['questions', 'finalized_at', 'TEXT'],
  ['questions', 'media_file', 'TEXT'],
  ['questions', 'media_mime', 'TEXT'],
  ['questions', 'media_kind', 'TEXT'],
  ['submissions', 'is_pass', 'INTEGER NOT NULL DEFAULT 0'],
];

function migrate(db) {
  for (const [table, col, ddl] of MIGRATIONS) {
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    if (cols.size === 0) continue; // таблицы ещё нет — её создаст schema.sql
    if (!cols.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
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
