-- ===================================================================
--  Димаджинариум — схема SQLite (заготовка M0, ещё не подключена к движку).
--  6 команд × 6 вопросов; на вопрос автора отвечают 5 остальных команд.
-- ===================================================================
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  is_bot INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS games (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'questions', 'playing', 'finished')),
  current_round INTEGER NOT NULL DEFAULT 0, -- 1..6
  current_slot INTEGER NOT NULL DEFAULT 0   -- 0..5 (позиция в раунде)
);

-- Вопросы, присланные командами до игры: 6 команд × 6 вопросов = 36.
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  author_team_id INTEGER NOT NULL REFERENCES teams(id),
  round_no INTEGER NOT NULL CHECK (round_no BETWEEN 1 AND 6),
  slot_no INTEGER NOT NULL CHECK (slot_no BETWEEN 0 AND 5),
  text TEXT NOT NULL,
  answer TEXT NOT NULL,
  answer_type TEXT NOT NULL CHECK (answer_type IN ('exact', 'surname', 'pair')),
  accepted_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  UNIQUE (game_id, author_team_id, round_no),
  UNIQUE (game_id, round_no, slot_no)
);

-- Ответы команд на чужие вопросы (5 из 6 команд на каждый вопрос).
CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY,
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  team_id INTEGER NOT NULL REFERENCES teams(id),
  answer_raw TEXT,
  is_correct INTEGER CHECK (is_correct IN (0, 1) OR is_correct IS NULL),
  submitted_at TEXT,
  checked_at TEXT,
  UNIQUE (question_id, team_id)
);

-- Ledger начислений: одна строка на получателя очков за вопрос.
-- При k=0 и k=5 начислений нет вовсе (CHECK points > 0).
CREATE TABLE IF NOT EXISTS score_events (
  id INTEGER PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  team_id INTEGER NOT NULL REFERENCES teams(id),
  role TEXT NOT NULL CHECK (role IN ('player', 'author')),
  points INTEGER NOT NULL CHECK (points > 0),
  correct_count INTEGER NOT NULL CHECK (correct_count BETWEEN 1 AND 4),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (question_id, team_id, role)
);

CREATE VIEW IF NOT EXISTS v_team_totals AS
SELECT t.id AS team_id, t.name, COALESCE(SUM(e.points), 0) AS points
FROM teams t
LEFT JOIN score_events e ON e.team_id = t.id
GROUP BY t.id;
