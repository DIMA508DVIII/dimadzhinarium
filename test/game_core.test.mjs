import test from 'node:test';
import assert from 'node:assert/strict';
import {
  openDb,
  joinTeam,
  submitPackage,
  startGame,
  submitAnswer,
  finalizeQuestion,
  setScoringMode,
  adminState,
  teamState,
  leaderboard,
  listTeams,
  getCurrentQuestion,
  getGame,
  normalizeQuestion,
  updateSettings,
  advanceAfterReveal,
  processDue,
} from '../src/game.mjs';
import { scoreQuestion } from '../src/scoring.mjs';

function mkQuestions(teamName, count = 6) {
  return Array.from({ length: count }, (_, i) => ({
    text: `Вопрос ${i + 1} команды «${teamName}»: назовите загаданное слово?`,
    answer: `Ответ-${teamName}-${i + 1}`,
  }));
}

function submitJson(db, token, questions) {
  return submitPackage(db, token, { format: 'json', json: JSON.stringify({ questions }) });
}

function setup(n, { submit = true } = {}) {
  const db = openDb(':memory:');
  const teams = [];
  for (let i = 0; i < n; i += 1) {
    const { team, token } = joinTeam(db, `Команда ${i + 1}`);
    teams.push({ ...team, token });
    if (submit) submitJson(db, token, mkQuestions(team.name));
  }
  return { db, teams };
}

test('лобби: вход команды, дубль имени, лимиты и пакет из 6 вопросов', () => {
  const db = openDb(':memory:');
  const a = joinTeam(db, 'Альфа');
  assert.ok(a.token.length >= 16);
  assert.equal(a.team.position, 0);
  assert.throws(() => joinTeam(db, 'альфа'), /уже есть/);
  assert.throws(() => joinTeam(db, 'x'), /от 2 до 40/);
  assert.throws(
    () =>
      submitPackage(db, a.token, {
        format: 'json',
        json: JSON.stringify({ questions: mkQuestions('Альфа', 5) }),
      }),
    /ровно 6 вопросов/
  );
  assert.throws(
    () =>
      submitPackage(db, a.token, {
        format: 'json',
        json: JSON.stringify({
          questions: [{ text: 'Коротко', answer: 'да' }, ...mkQuestions('Альфа', 6).slice(1)],
        }),
      }),
    /не прошёл проверку/
  );
  submitJson(db, a.token, mkQuestions('Альфа'));
  const teams = listTeams(db);
  assert.equal(teams[0].questions_count, 6);
  // повторная отправка заменяет пакет
  submitJson(db, a.token, mkQuestions('Новый пакет'));
  const q = db.prepare('SELECT * FROM questions WHERE author_team_id = ? ORDER BY round_no').get(a.team.id);
  assert.match(q.text, /Новый пакет/);
  assert.equal(q.round_no, 1);
  assert.equal(q.slot_no, 0);
});

test('старт игры: нужны 3…7 команд и пакеты у всех', () => {
  const { db, teams } = setup(2);
  assert.throws(() => startGame(db), /минимум 3 команды/);
  const third = joinTeam(db, 'Команда 3');
  assert.throws(() => startGame(db), /не все прислали пакеты/);
  submitJson(db, third.token, mkQuestions('Команда 3'));
  const game = startGame(db);
  assert.equal(game.status, 'playing');
  assert.equal(game.team_count, 3);
  assert.equal(game.current_round, 1);
  assert.equal(game.current_slot, 0);
  // после старта регистрация/пакеты закрыты
  assert.throws(() => joinTeam(db, 'Опоздавшая'), /регистрация закрыта/);
  assert.throws(() => submitJson(db, teams[0].token, mkQuestions('Команда 1')), /приём пакетов закрыт/);
  assert.throws(() => setScoringMode(db, 'hardcore'), /только до старта/);
});

test('зачёт «Зачёт: …» из DOCX/JSON нормализуется в answer + accepted_answers', async () => {
  const db = openDb(':memory:');
  const a = joinTeam(db, 'Знатоки');
  const b = joinTeam(db, 'Эрудиты');
  const c = joinTeam(db, 'Мудрецы');
  const questions = mkQuestions('Знатоки');
  questions[0] = {
    text: 'Кто написал роман в стихах «Евгений Онегин»?',
    answer: 'Пушкин\n\nЗачёт: Александр Сергеевич Пушкин',
  };
  submitJson(db, a.token, questions);
  submitJson(db, b.token, mkQuestions('Эрудиты'));
  submitJson(db, c.token, mkQuestions('Мудрецы'));
  const norm = normalizeQuestion({ answer: 'Пушкин\n\nЗачёт: Пушкин Александр; Александр Сергеевич Пушкин' });
  assert.equal(norm.answer, 'Пушкин');
  assert.equal(norm.accepted_answers, 'Пушкин Александр; Александр Сергеевич Пушкин');

  startGame(db);
  const q = getCurrentQuestion(db);
  assert.equal(q.author_team_id, a.team.id);
  assert.equal(q.answer, 'Пушкин');
  // верный ответ по зачёту (ФИО), второй отвечающий — неверно
  submitAnswer(db, b.token, 'александр сергеевич пушкин');
  submitAnswer(db, c.token, 'Лермонтов');
  const res = finalizeQuestion(db);
  assert.equal(res.k, 1);
  assert.equal(res.answering, 2);
  assert.deepEqual(
    res.awards.map((x) => [x.teamId, x.role, x.points]),
    [
      [b.team.id, 'player', 1],
      [a.team.id, 'author', 1],
    ]
  );
  // после фиксации — фаза показа ответа (тот же вопрос), затем следующий
  let game = getGame(db);
  assert.equal(game.status, 'playing');
  assert.equal(game.phase, 'reveal');
  assert.equal(game.current_round, 1);
  assert.equal(game.current_slot, 0);
  assert.equal(getCurrentQuestion(db, game).finalized_at !== null, true);
  assert.throws(() => finalizeQuestion(db), /уже зафиксирован/);
  processDue(db, Date.now() + 60000 + 8000 + 100);
  game = getGame(db);
  assert.equal(game.phase, 'question');
  assert.equal(game.current_round, 1);
  assert.equal(game.current_slot, 1);
  assert.equal(getCurrentQuestion(db, game).author_team_id, b.team.id);
  assert.ok(game.deadline_at_ms > Date.now());
});

test('режимы normal/hardcore: N=4, k=1 → автору 1 (normal) или 2 (hardcore)', () => {
  for (const [mode, expectedAuthor] of [
    ['normal', 1],
    ['hardcore', 2],
  ]) {
    const { db, teams } = setup(4);
    startGame(db, { mode });
    const q = getCurrentQuestion(db);
    assert.equal(q.author_team_id, teams[0].id);
    submitAnswer(db, teams[1].token, q.answer); // верно
    submitAnswer(db, teams[2].token, 'Неверно');
    // teams[3] не ответил — считается неверным
    const res = finalizeQuestion(db);
    assert.equal(res.k, 1);
    assert.equal(res.answering, 3);
    const byRole = Object.fromEntries(res.awards.map((a) => [a.role + ':' + a.teamId, a.points]));
    assert.equal(byRole['player:' + teams[1].id], 2); // answering − k = 2
    assert.equal(byRole['author:' + teams[0].id], expectedAuthor);
    assert.equal(res.awards.length, 2);
  }
});

test('ручные поправки ведущего (overrides) и idempotent-начисления', () => {
  const { db, teams } = setup(4);
  startGame(db, { mode: 'normal' });
  const q = getCurrentQuestion(db);
  // авто: teams[1] ответил неверно, teams[2] — верно
  submitAnswer(db, teams[1].token, 'мимо');
  submitAnswer(db, teams[2].token, q.answer);
  submitAnswer(db, teams[3].token, 'мимо');
  const res = finalizeQuestion(db, {
    overrides: { [teams[1].id]: true, [teams[2].id]: false },
  });
  assert.equal(res.k, 1);
  assert.deepEqual(
    res.results.map((r) => [r.teamId, r.autoCorrect, r.isCorrect]),
    [
      [teams[1].id, false, true],
      [teams[2].id, true, false],
      [teams[3].id, false, false],
    ]
  );
  const leader = leaderboard(db);
  assert.equal(leader.find((t) => t.teamId === teams[1].id).points, 2);
  assert.equal(leader.find((t) => t.teamId === teams[0].id).points, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM score_events').get().c, 2);
});

test('вся партия N=6 (36 вопросов): лидерборд совпадает с ручным расчётом', () => {
  const { db, teams } = setup(6);
  startGame(db, { mode: 'normal' });
  const expected = Object.fromEntries(teams.map((t) => [t.id, 0]));
  let totalAwarded = 0;
  for (let n = 0; n < 36; n += 1) {
    const game = getGame(db);
    assert.equal(game.phase, 'question');
    const q = getCurrentQuestion(db, game);
    const authorIdx = q.slot_no;
    const answering = teams.filter((t, i) => i !== authorIdx);
    const k = ((n * 7 + authorIdx * 3) % 5) + 1; // 1..5
    const shuffled = [...answering].sort((a, b) => ((a.id * 31 + n) % 7) - ((b.id * 31 + n) % 7));
    for (let i = 0; i < shuffled.length; i += 1) {
      submitAnswer(db, shuffled[i].token, i < k ? q.answer : 'Неверно');
    }
    const res = finalizeQuestion(db);
    assert.equal(res.k, k);
    assert.equal(res.answering, 5);
    assert.equal(res.phase, 'reveal');
    const tbl = scoreQuestion(k, 5, 'normal');
    for (const a of res.awards) expected[a.teamId] += a.points;
    totalAwarded += tbl.total;
    const adv = advanceAfterReveal(db, { force: true });
    if (n < 35) assert.equal(adv.finished, false);
    else assert.equal(adv.finished, true);
  }
  assert.equal(getGame(db).status, 'finished');
  const leader = leaderboard(db);
  for (const t of leader) assert.equal(t.points, expected[t.teamId], `команда ${t.name}`);
  assert.equal(
    leader.reduce((s, t) => s + t.points, 0),
    totalAwarded
  );
  const st = adminState(db);
  assert.equal(st.game.status, 'finished');
  assert.equal(st.game.totalQuestions, 36);
  assert.equal(st.question, null);
  assert.equal(st.leaderboard.length, 6);
  for (const row of st.leaderboard) assert.equal(row.points, expected[row.teamId]);
});


test('таймер: время вопроса вышло → автозакрытие (k=0), показ ответа → следующий вопрос', () => {
  const db = openDb(':memory:');
  const teams = [];
  for (const name of ['Альфа', 'Бета', 'Гамма']) {
    const { team, token } = joinTeam(db, name);
    teams.push({ ...team, token });
    submitJson(db, token, mkQuestions(name));
  }
  startGame(db);
  let game = getGame(db);
  assert.equal(game.phase, 'question');
  assert.equal(game.question_time_ms, 60000);
  assert.equal(game.reveal_ms, 8000);
  assert.ok(game.deadline_at_ms - Date.now() <= 60000);
  const st = adminState(db);
  assert.equal(st.game.phase, 'question');
  assert.ok(st.game.timeLeftMs > 0 && st.game.timeLeftMs <= 60000);
  assert.equal(st.canFinalize, true);
  assert.equal(st.canNext, false);

  // ответ до дедлайна принимается
  const q = getCurrentQuestion(db, game);
  submitAnswer(db, teams[1].token, 'Неверно');
  assert.equal(getGame(db).phase, 'question');

  // время вышло → автозакрытие без ответов верных (k=0 → очков никому)
  const t1 = Date.now() + 61000;
  const afterDeadline = processDue(db, t1);
  assert.equal(afterDeadline.phase, 'reveal');
  assert.equal(afterDeadline.current_round, 1);
  assert.equal(afterDeadline.current_slot, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM score_events').get().c, 0);
  // в фазе показа ответы не принимаются
  assert.throws(() => submitAnswer(db, teams[2].token, 'Поздно'), /время на ответ вышло/);
  const stReveal = adminState(db);
  assert.equal(stReveal.game.phase, 'reveal');
  assert.ok(stReveal.game.revealLeftMs > 0);
  assert.equal(stReveal.question.finalized, true);
  assert.equal(stReveal.canFinalize, false);
  assert.equal(stReveal.canNext, true);
  // в состоянии команды виден правильный ответ
  const teamSt = teamState(db, teams[0].token);
  assert.equal(teamSt.game.phase, 'reveal');
  assert.equal(teamSt.question.answer, q.answer);
  assert.equal(teamSt.question.finalized, true);

  // показ ответа закончился → следующий вопрос с новым дедлайном
  const t2 = t1 + 8000 + 100;
  const next = processDue(db, t2);
  assert.equal(next.phase, 'question');
  assert.equal(next.current_slot, 1);
  assert.equal(next.current_round, 1);
  assert.equal(next.deadline_at_ms, t2 + 60000);
  const q2 = getCurrentQuestion(db, next);
  assert.equal(q2.author_team_id, teams[1].id);
});

test('настройки таймера и режима (до старта): updateSettings', () => {
  const { db } = setup(3);
  const g = updateSettings(db, { questionTimeMs: 30000, revealMs: 3000, scoringMode: 'hardcore' });
  assert.equal(g.question_time_ms, 30000);
  assert.equal(g.reveal_ms, 3000);
  assert.equal(g.scoring_mode, 'hardcore');
  assert.throws(() => updateSettings(db, { questionTimeMs: 1000 }), /от 5 до 600 секунд/);
  assert.throws(() => updateSettings(db, { revealMs: 100 }), /от 1 до 120 секунд/);
  assert.throws(() => updateSettings(db, { scoringMode: 'x' }), /режим должен быть/);
  startGame(db);
  assert.throws(() => updateSettings(db, { questionTimeMs: 30000 }), /только до старта/);
  assert.equal(getGame(db).question_time_ms, 30000);
});
