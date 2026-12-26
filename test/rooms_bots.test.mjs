import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import { loadBank } from '../src/bank_check.mjs';
import {
  addBotTeams,
  adminState,
  advanceAfterReveal,
  createRoom,
  ensureRoom,
  finalizeQuestion,
  getCurrentQuestion,
  getGame,
  joinTeam,
  leaderboard,
  listArchives,
  listRooms,
  listTeams,
  newGame,
  removeBotTeam,
  roomExists,
  startGame,
  submitAnswer,
  submitPackage,
  updateSettings,
} from '../src/game.mjs';

const mk = (name) =>
  Array.from({ length: 6 }, (_, i) => ({
    text: `Вопрос ${i + 1} команды «${name}»: как называется загаданное слово в этой загадке?`,
    answer: `Ответ-${name}-${i + 1}`,
  }));

function makeBotBank(dir, count = 24) {
  const path = join(dir, 'bank.db');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE question_bank (question_key TEXT PRIMARY KEY, question_text TEXT, answer TEXT,
    package_id TEXT, accepted_answers TEXT, rejected_answers TEXT, needs_media INTEGER)`);
  const ins = db.prepare(
    `INSERT INTO question_bank (question_key, question_text, answer, package_id, accepted_answers,
       rejected_answers, needs_media) VALUES (?, ?, ?, ?, NULL, NULL, ?)`
  );
  for (let i = 1; i <= count; i += 1) {
    ins.run(
      `K${i}`,
      `Банковский вопрос номер ${i}: назовите загаданное число из условия задачи про ${i}?`,
      `Число-${i}`,
      'TEST_PACK',
      i % 7 === 0 ? 1 : 0
    );
  }
  db.close();
  return path;
}

test('комнаты: изоляция команд, игр, лидерборда, архива и настроек', () => {
  const db = openDb(':memory:');
  ensureRoom(db, 'main');
  const { room: r2, adminToken } = createRoom(db, { title: 'Вторая', adminToken: 'tok-room2' });
  assert.match(r2.id, /^[a-z0-9]{4}$/);
  assert.equal(adminToken, 'tok-room2');
  assert.equal(r2.title, 'Вторая');
  assert.equal(roomExists(db, r2.id), true);
  assert.equal(roomExists(db, 'nope'), false);
  assert.throws(() => createRoom(db, { code: 'admin' }), /некорректный код/);
  assert.throws(() => createRoom(db, { code: r2.id }), /уже есть/);
  assert.equal(listRooms(db).length, 2);

  // одинаковые имена команд в разных комнатах — можно
  const a1 = joinTeam(db, 'Альфа', 'main');
  const a2 = joinTeam(db, 'Альфа', r2.id);
  const b2 = joinTeam(db, 'Бета', r2.id);
  const c2 = joinTeam(db, 'Гамма', r2.id);
  assert.notEqual(a1.team.id, a2.team.id);
  assert.throws(() => joinTeam(db, 'альфа', 'main'), /уже есть/);

  // пакеты и старт только во второй комнате
  for (const [name, token] of [
    ['Альфа', a2.token],
    ['Бета', b2.token],
    ['Гамма', c2.token],
  ]) {
    submitPackage(db, token, { format: 'json', json: JSON.stringify({ questions: mk(name) }) });
  }
  assert.throws(() => startGame(db, {}, 'main'), /минимум 3 команды/);
  startGame(db, {}, r2.id);
  assert.equal(getGame(db, r2.id).status, 'playing');
  assert.equal(getGame(db, 'main').status, 'questions', 'main не затронута');
  assert.equal(getCurrentQuestion(db, getGame(db, r2.id)).author_name, 'Альфа');
  assert.equal(getCurrentQuestion(db, getGame(db, 'main')), null);

  // команда из main не может отвечать в игре второй комнаты
  assert.throws(() => submitAnswer(db, a1.token, 'Ответ-Альфа-1'), /игра не идёт/);
  // а команды второй комнаты отвечают как обычно
  submitAnswer(db, b2.token, `Ответ-Альфа-1`);
  const fin = finalizeQuestion(db, { room: r2.id });
  assert.equal(fin.k, 1);
  advanceAfterReveal(db, { force: true, room: r2.id });

  assert.equal(leaderboard(db, r2.id).length, 3);
  assert.equal(leaderboard(db, 'main').length, 1);
  const st = adminState(db, r2.id);
  assert.equal(st.room.id, r2.id);
  assert.equal(st.room.title, 'Вторая');
  assert.equal(st.rooms.length, 2);

  // настройки — по комнатам
  updateSettings(db, { questionTimeMs: 30000 }, 'main');
  assert.equal(getGame(db, 'main').question_time_ms, 30000);
  assert.equal(getGame(db, r2.id).question_time_ms, 60000);

  // доигрываем вторую комнату (17 вопросов после первого) и архивируем
  for (let n = 0; n < 17; n += 1) {
    finalizeQuestion(db, { room: r2.id });
    advanceAfterReveal(db, { force: true, room: r2.id });
  }
  assert.equal(getGame(db, r2.id).status, 'finished');
  const arch = newGame(db, { room: r2.id });
  assert.ok(arch.archived);
  assert.equal(listArchives(db, 20, r2.id).length, 1);
  assert.equal(listArchives(db, 20, 'main').length, 0);
  assert.equal(listArchives(db, 20, 'main').length, 0);
  assert.equal(listTeams(db, r2.id).length, 0);
  assert.equal(listTeams(db, 'main').length, 1, 'команда main осталась');
  db.close();
});

test('боты в лобби: пакеты из банка, старт с ботами, запреты', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dim-bots-'));
  try {
    const bank = loadBank(makeBotBank(dir));
    assert.equal(bank.available, true);
    const db = openDb(':memory:');
    ensureRoom(db, 'main');
    const human = joinTeam(db, 'Знатоки');
    submitPackage(db, human.token, { format: 'json', json: JSON.stringify({ questions: mk('Знатоки') }) });

    assert.throws(() => addBotTeams(db, { count: 1, room: 'main', bank: null }), /банк LQUIZ не найден/);
    const res = addBotTeams(db, { count: 2, room: 'main', bank });
    assert.equal(res.added.length, 2);
    assert.deepEqual(
      res.added.map((b) => b.name),
      ['Бот 1', 'Бот 2']
    );
    const teams = listTeams(db, 'main');
    assert.equal(teams.length, 3);
    assert.ok(teams.filter((t) => t.is_bot).every((t) => t.questions_count === 6));
    // тексты вопросов ботов не повторяются
    const texts = db.prepare('SELECT text FROM questions').all().map((q) => q.text);
    assert.equal(new Set(texts).size, texts.length);
    // в мете бота нет предупреждений про дубли банка (он и есть банк), но сложность есть
    const meta = JSON.parse(db.prepare('SELECT meta FROM packages WHERE team_id = ?').get(teams[2].id).meta);
    assert.ok(!(meta.warnings || []).some((w) => /дубль/.test(w)));
    assert.ok(meta.difficulty && meta.difficulty.average >= 1 && meta.difficulty.average <= 5);

    // нельзя убрать не последнего бота и не бота
    assert.throws(() => removeBotTeam(db, teams[1].id, 'main'), /только последнего бота/);
    assert.throws(() => removeBotTeam(db, human.team.id, 'main'), /не бот/);

    const before = adminState(db, 'main');
    assert.equal(before.canStart, true);
    const bot1 = before.teams.find((t) => t.name === 'Бот 1');
    assert.ok(bot1 && bot1.isBot && bot1.submitted);

    startGame(db, {}, 'main');
    assert.equal(getGame(db, 'main').status, 'playing');
    assert.throws(() => addBotTeams(db, { count: 1, room: 'main', bank }), /только в лобби/);
    assert.throws(() => removeBotTeam(db, teams[2].id, 'main'), /только в лобби/);
    assert.equal(getCurrentQuestion(db, getGame(db, 'main')).author_name, 'Знатоки');

    for (let n = 0; n < 18; n += 1) {
      finalizeQuestion(db);
      advanceAfterReveal(db, { force: true });
    }
    assert.equal(getGame(db, 'main').status, 'finished');
    const lb = leaderboard(db, 'main');
    assert.equal(lb.length, 3);
    assert.equal(lb.filter((r) => r.isBot).length, 2);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('боты: удаление последнего бота и повторное добавление', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dim-bots2-'));
  try {
    const bank = loadBank(makeBotBank(dir));
    const db = openDb(':memory:');
    ensureRoom(db, 'main');
    joinTeam(db, 'Знатоки');
    addBotTeams(db, { count: 2, room: 'main', bank });
    const teams = listTeams(db, 'main');
    const last = teams[2];
    const rm = removeBotTeam(db, last.id, 'main');
    assert.equal(rm.name, last.name);
    assert.equal(listTeams(db, 'main').length, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM questions WHERE author_team_id = ?').get(last.id).c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM packages WHERE team_id = ?').get(last.id).c, 0);
    const again = addBotTeams(db, { count: 1, room: 'main', bank });
    assert.equal(again.added[0].name, 'Бот 2');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
