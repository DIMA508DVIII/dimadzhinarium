// ===================================================================
//  db.mjs — открытие SQLite (node:sqlite) и применение schema.sql.
// ===================================================================
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCHEMA_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'schema.sql');

/** Открыть БД (':memory:' или файл) и применить схему (CREATE IF NOT EXISTS). */
export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'));
  return db;
}
