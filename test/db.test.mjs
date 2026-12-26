import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import { joinTeam, submitPackage, startGame, getGame, getCurrentQuestion } from '../src/game.mjs';

test('миграция старой БД: openDb добавляет колонки таймера/пакетов, на мигрированной БД можно играть', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dim-migrate-'));
  const path = join(dir, 'old.db');
  try {
    // «старая» схема (до появления packages, teams.token и таймера)
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
        is_bot INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE games (id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        status TEXT NOT NULL DEFAULT 'draft',
        team_count INTEGER NOT NULL DEFAULT 6,
        scoring_mode TEXT NOT NULL DEFAULT 'normal',
        current_round INTEGER NOT NULL DEFAULT 0,
        current_slot INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE questions (id INTEGER PRIMARY KEY, game_id TEXT NOT NULL,
        author_team_id INTEGER NOT NULL, round_no INTEGER NOT NULL, slot_no INTEGER NOT NULL,
        text TEXT NOT NULL, answer TEXT NOT NULL, accepted_answers TEXT, rejected_answers TEXT,
        commentary TEXT, status TEXT NOT NULL DEFAULT 'pending');
      INSERT INTO games (id, status, scoring_mode) VALUES ('main', 'questions', 'normal');
    `);
    old.close();

    const db = openDb(path);
    const cols = (table) =>
      new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const c of ['phase', 'question_time_ms', 'reveal_ms', 'deadline_at_ms', 'phase_started_at_ms']) {
      assert.ok(cols('games').has(c), `games.${c} не добавлена миграцией`);
    }
    assert.ok(cols('teams').has('token'));
    assert.ok(cols('questions').has('finalized_at'));
    assert.ok(cols('questions').has('submitted_at'));
    for (const c of ['media_file', 'media_mime', 'media_kind']) {
      assert.ok(cols('questions').has(c), `questions.${c} не добавлена миграцией`);
    }
    assert.ok(cols('submissions').has('is_pass'));
    // комнаты: teams пересобрана под UNIQUE(game_id, name)
    assert.ok(cols('teams').has('game_id'));
    for (const room of ['room2', 'room3']) {
      db.prepare('INSERT INTO rooms (id, title) VALUES (?, ?)').run(room, room);
      db.prepare("INSERT INTO games (id, status) VALUES (?, 'questions')").run(room);
    }
    db.prepare("INSERT INTO teams (game_id, name, token) VALUES ('room2', 'Дубль', 't-a')").run();
    db.prepare("INSERT INTO teams (game_id, name, token) VALUES ('room3', 'Дубль', 't-b')").run();
    assert.throws(
      () => db.prepare("INSERT INTO teams (game_id, name, token) VALUES ('room2', 'Дубль', 't-x')").run(),
      /UNIQUE/
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM teams WHERE game_id = 'room2'").get().c, 1);

    // на мигрированной БД игра запускается и таймер выставлен
    const mk = (name) =>
      Array.from({ length: 6 }, (_, i) => ({
        text: `Вопрос ${i + 1} команды «${name}»: назовите слово?`,
        answer: `Ответ-${name}-${i + 1}`,
      }));
    for (const name of ['Альфа', 'Бета', 'Гамма']) {
      const { token } = joinTeam(db, name);
      submitPackage(db, token, { format: 'json', json: JSON.stringify({ questions: mk(name) }) });
    }
    const game = startGame(db);
    assert.equal(game.status, 'playing');
    assert.equal(game.phase, 'question');
    assert.equal(game.question_time_ms, 60000);
    assert.ok(game.deadline_at_ms > Date.now());
    assert.ok(getCurrentQuestion(db, getGame(db)));
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
