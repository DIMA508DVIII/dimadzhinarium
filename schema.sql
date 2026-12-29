-- ===================================================================
--  Димаджинариум — схема SQLite (сервер: комнаты, лобби + игра).
--  Комнат может быть несколько (rooms.id = games.id, код комнаты, 'main' по умолчанию).
--  В комнате от 3 до 7 команд (team_count); на вопрос автора отвечают N−1 команд.
--  В раунде r слот i — вопрос №r команды с позицией i (порядок команд).
-- ===================================================================
PRAGMA foreign_keys = ON;

-- Комнаты (несколько одновременных игр). admin_token — свой токен ведущего
-- (NULL → подходит мастер-токен ADMIN_TOKEN сервера).
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,                                  -- код комнаты (slug), он же games.id
  title TEXT,                                           -- название комнаты (необязательно)
  admin_token TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY,
  game_id TEXT NOT NULL DEFAULT 'main' REFERENCES games(id) ON DELETE CASCADE, -- комната
  name TEXT NOT NULL,
  token TEXT UNIQUE,                                    -- токен команды (вход в лобби/игру)
  is_bot INTEGER NOT NULL DEFAULT 0,                    -- ботовая команда (участник)
  position INTEGER NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 6), -- порядок в раунде
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (game_id, name)
);

CREATE TABLE IF NOT EXISTS games (
  id TEXT PRIMARY KEY,                                  -- код комнаты ('main' по умолчанию)
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'questions', 'playing', 'finished')),
  team_count INTEGER NOT NULL DEFAULT 6 CHECK (team_count BETWEEN 3 AND 7),
  scoring_mode TEXT NOT NULL DEFAULT 'normal' CHECK (scoring_mode IN ('normal', 'hardcore')),
  current_round INTEGER NOT NULL DEFAULT 0, -- 1..6 (номер вопроса автора)
  current_slot INTEGER NOT NULL DEFAULT 0,  -- 0..team_count−1 (позиция команды в раунде)
  phase TEXT NOT NULL DEFAULT 'question' CHECK (phase IN ('question', 'reveal')),
  question_time_ms INTEGER NOT NULL DEFAULT 60000, -- время на ответ (мс)
  reveal_ms INTEGER NOT NULL DEFAULT 8000,         -- показ правильного ответа (мс)
  deadline_at_ms INTEGER,                          -- epoch ms: конец времени на ответ (phase='question')
  phase_started_at_ms INTEGER,                    -- epoch ms: начало фазы (для 'reveal')
  paused_at_ms INTEGER,                           -- epoch ms: когда ведущий поставил вопрос на паузу (NULL — не на паузе)
  pause_remaining_ms INTEGER                      -- сколько времени на ответ оставалось на момент паузы
);

-- Архив сыгранных партий: при «Новой игре» финишировавшая партия кладётся сюда.
CREATE TABLE IF NOT EXISTS games_archive (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id TEXT NOT NULL DEFAULT 'main',           -- комната, к которой относится партия
  archived_at_ms INTEGER NOT NULL,
  team_count INTEGER NOT NULL,
  scoring_mode TEXT NOT NULL,
  leaderboard TEXT NOT NULL,                      -- JSON: [{ teamId, name, position, points }]
  payload TEXT NOT NULL                           -- JSON: { game, teams, leaderboard, questions }
);

-- Присланные командами пакеты (сырьё/мета для админки).
CREATE TABLE IF NOT EXISTS packages (
  team_id INTEGER PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  format TEXT NOT NULL CHECK (format IN ('json', 'docx')),
  payload TEXT,                               -- сырой JSON (для json) / имя файла (для docx)
  meta TEXT,                                  -- JSON: { warnings, questionsCount, filename }
  submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Вопросы, присланные командами до игры: по 6 вопросов от команды (round_no = 1..6).
-- Зачёт — как в LQUIZ: answer + accepted_answers/rejected_answers (строки через «;»).
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  author_team_id INTEGER NOT NULL REFERENCES teams(id),
  round_no INTEGER NOT NULL CHECK (round_no BETWEEN 1 AND 6),
  slot_no INTEGER NOT NULL CHECK (slot_no BETWEEN 0 AND 6),
  text TEXT NOT NULL,
  answer TEXT NOT NULL,
  accepted_answers TEXT,
  rejected_answers TEXT,
  commentary TEXT,
  media_file TEXT,                            -- имя картинки-раздатки в media-каталоге (если есть)
  media_mime TEXT,                            -- MIME картинки (image/png, image/jpeg, …)
  media_kind TEXT,                            -- тип медиа ('graphics')
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finalized_at TEXT,                          -- когда вопрос закрыт (подсчитаны очки)
  UNIQUE (game_id, author_team_id, round_no),
  UNIQUE (game_id, round_no, slot_no)
);

-- Ответы команд на чужие вопросы (N−1 команд на каждый вопрос).
-- Запас вопросов для новых команд (загружается из data/questions_<пакет>.json
-- при старте сервера; см. src/stock.mjs). Сейчас — пакет BINGO_TG из банка LQUIZ.
CREATE TABLE IF NOT EXISTS stock_questions (
  id INTEGER PRIMARY KEY,
  package TEXT NOT NULL,                       -- имя пакета-источника (BINGO_TG)
  question_key TEXT NOT NULL UNIQUE,           -- id вопроса в банке (q_…)
  text TEXT NOT NULL,
  answer TEXT NOT NULL,
  accepted_answers TEXT,
  rejected_answers TEXT,
  commentary TEXT,
  author TEXT,
  source_url TEXT,
  difficulty REAL                              -- эвристика сложности 1…5
);

CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY,
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  team_id INTEGER NOT NULL REFERENCES teams(id),
  answer_raw TEXT,
  is_pass INTEGER NOT NULL DEFAULT 0,         -- команда нажала «ПАС» (явный отказ от ответа)
  is_correct INTEGER CHECK (is_correct IN (0, 1) OR is_correct IS NULL),
  submitted_at TEXT,
  checked_at TEXT,
  UNIQUE (question_id, team_id)
);

-- Ledger начислений: одна строка на получателя очков за вопрос.
-- При k=0 и k=answering (все ответили верно) начислений нет вовсе (CHECK points > 0).
CREATE TABLE IF NOT EXISTS score_events (
  id INTEGER PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  team_id INTEGER NOT NULL REFERENCES teams(id),
  role TEXT NOT NULL CHECK (role IN ('player', 'author')),
  points INTEGER NOT NULL CHECK (points > 0),
  correct_count INTEGER NOT NULL CHECK (correct_count BETWEEN 1 AND 6),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (question_id, team_id, role)
);

CREATE VIEW IF NOT EXISTS v_team_totals AS
SELECT t.id AS team_id, t.name, COALESCE(SUM(e.points), 0) AS points
FROM teams t
LEFT JOIN score_events e ON e.team_id = t.id
GROUP BY t.id;
