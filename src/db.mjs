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
  ['teams', 'game_id', "TEXT NOT NULL DEFAULT 'main'"],
  ['games_archive', 'game_id', "TEXT NOT NULL DEFAULT 'main'"],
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

// Старые БД: у teams был UNIQUE(name) на всю базу — для комнат нужен UNIQUE(game_id, name).
// Пересобираем таблицу teams (данные сохраняются, game_id = 'main').
function rebuildTeamsForRooms(db) {
  const cols = db.prepare('PRAGMA table_info(teams)').all().map((c) => c.name);
  if (cols.length === 0) return;
  let globalNameUnique = false;
  for (const idx of db.prepare('PRAGMA index_list(teams)').all()) {
    if (!Number(idx.unique)) continue;
    const ic = db
      .prepare(`PRAGMA index_info(${JSON.stringify(String(idx.name))})`)
      .all()
      .map((c) => c.name);
    if (ic.length === 1 && ic[0] === 'name') globalNameUnique = true;
  }
  if (!globalNameUnique) return;
  db.exec('DROP VIEW IF EXISTS v_team_totals');
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    db.exec(`CREATE TABLE teams_new (
      id INTEGER PRIMARY KEY,
      game_id TEXT NOT NULL DEFAULT 'main' REFERENCES games(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      token TEXT UNIQUE,
      is_bot INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 6),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (game_id, name)
    )`);
    const hasGameId = cols.includes('game_id');
    db.exec(
      `INSERT INTO teams_new (id, game_id, name, token, is_bot, position, created_at)
       SELECT id, ${hasGameId ? "COALESCE(game_id, 'main')" : "'main'"}, name, token,
              COALESCE(is_bot, 0), COALESCE(position, 0), COALESCE(created_at, CURRENT_TIMESTAMP)
         FROM teams`
    );
    db.exec('DROP TABLE teams');
    db.exec('ALTER TABLE teams_new RENAME TO teams');
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* нет транзакции */
    }
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
  db.exec(`CREATE VIEW IF NOT EXISTS v_team_totals AS
    SELECT t.id AS team_id, t.name, COALESCE(SUM(e.points), 0) AS points
      FROM teams t
      LEFT JOIN score_events e ON e.team_id = t.id
     GROUP BY t.id`);
}

/** Открыть БД (':memory:' или файл) и применить схему (CREATE IF NOT EXISTS + миграции). */
export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'));
  migrate(db);
  rebuildTeamsForRooms(db);
  return db;
}
