import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  pauseQuestion,
  resumeQuestion,
  newGame,
  listArchives,
  publicState,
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


test('пауза: таймер замирает, ответы не принимаются, продолжение с остатка', () => {
  const { db, teams } = setup(3);
  startGame(db);
  const game = getGame(db);
  const t0 = game.deadline_at_ms - game.question_time_ms;
  // пауза через 10 с после старта → осталось 50 с
  const p = pauseQuestion(db, { now: t0 + 10000 });
  assert.equal(p.remainingMs, 50000);
  let g = getGame(db);
  assert.equal(g.phase, 'question');
  assert.ok(g.paused_at_ms != null);
  assert.equal(g.deadline_at_ms, null);
  // время «идёт» далеко вперёд — вопрос не закрывается, пока пауза
  g = processDue(db, t0 + 10 * 60000);
  assert.equal(g.phase, 'question');
  assert.equal(getCurrentQuestion(db).finalized_at, null);
  // ответ на паузе — отказ 409
  assert.throws(() => submitAnswer(db, teams[1].token, 'Ответ-Команда 1-1'), /пауза/);
  // состояние админки и тайминги
  const st = adminState(db);
  assert.equal(st.game.paused, true);
  assert.equal(st.game.timeLeftMs, 50000);
  assert.equal(st.game.deadlineAtMs, null);
  assert.equal(st.canPause, false);
  assert.equal(st.canResume, true);
  // продолжить через 2 минуты — дедлайн = now + остаток
  const t1 = t0 + 120000;
  const r = resumeQuestion(db, { now: t1 });
  assert.equal(r.remainingMs, 50000);
  g = getGame(db);
  assert.equal(g.paused_at_ms, null);
  assert.equal(g.deadline_at_ms, t1 + 50000);
  // ответ снова принимается
  assert.doesNotThrow(() => submitAnswer(db, teams[1].token, 'Ответ-Команда 1-1'));
  // повторная пауза/резюме — ошибки
  pauseQuestion(db, { now: t1 + 1000 });
  assert.throws(() => pauseQuestion(db, { now: t1 + 2000 }), /уже на паузе/);
  resumeQuestion(db, { now: t1 + 3000 });
  assert.throws(() => resumeQuestion(db, { now: t1 + 4000 }), /не пауза/);
  // на паузе можно зафиксировать вопрос — пауза снимается
  pauseQuestion(db, { now: t1 + 5000 });
  finalizeQuestion(db, { now: t1 + 6000 });
  g = getGame(db);
  assert.equal(g.phase, 'reveal');
  assert.equal(g.paused_at_ms, null);
});

test('новая игра: финиш в архив, лобби сбрасывается и можно играть заново', () => {
  const { db } = setup(3);
  startGame(db);
  // пока идёт игра — нельзя
  assert.throws(() => newGame(db), /пока идёт текущая/);
  // доиграть все 18 вопросов
  for (let i = 0; i < 18; i += 1) {
    finalizeQuestion(db);
    advanceAfterReveal(db, { force: true });
  }
  assert.equal(getGame(db).status, 'finished');
  const res = newGame(db);
  assert.ok(res.archived && res.archived.id >= 1);
  assert.equal(res.game.status, 'questions');
  assert.equal(res.game.current_round, 0);
  assert.equal(res.game.paused_at_ms, null);
  assert.equal(listTeams(db).length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM questions').get().c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM submissions').get().c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM score_events').get().c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM packages').get().c, 0);
  const arch = listArchives(db);
  assert.equal(arch.length, 1);
  assert.equal(arch[0].teamCount, 3);
  assert.equal(arch[0].scoringMode, 'normal');
  assert.equal(arch[0].leaderboard.length, 3);
  assert.ok(arch[0].archivedAtMs > 0);
  assert.equal(arch[0].payload.questions.length, 18);
  // заново: команды входят, присылают пакеты, игра стартует
  const fresh = [];
  for (const name of ['Новая 1', 'Новая 2', 'Новая 3']) {
    const j = joinTeam(db, name);
    fresh.push(j);
    submitJson(db, j.token, mkQuestions(name));
  }
  const g = startGame(db);
  assert.equal(g.status, 'playing');
  assert.equal(g.team_count, 3);
  // сброс лобби без сыгранной партии — архив не растёт
  const { db: db2 } = setup(2);
  const r2 = newGame(db2);
  assert.equal(r2.archived, null);
  assert.equal(listTeams(db2).length, 0);
  assert.equal(listArchives(db2).length, 0);
});

test('publicState: экран зала — ответ скрыт до фиксации, пауза видна', () => {
  const { db, teams } = setup(3);
  startGame(db);
  let ps = publicState(db);
  assert.equal(ps.status, 'playing');
  assert.equal(ps.question.answer, null);
  assert.equal(ps.question.finalized, false);
  assert.ok(ps.question.text.length > 0);
  assert.equal(ps.question.authorName, teams[0].name);
  assert.equal(ps.game.paused, false);
  assert.equal(ps.game.totalQuestions, 18);
  assert.equal(ps.teams.length, 3);
  const game = getGame(db);
  const t0 = game.deadline_at_ms - game.question_time_ms;
  pauseQuestion(db, { now: t0 + 5000 });
  ps = publicState(db);
  assert.equal(ps.game.paused, true);
  assert.equal(ps.game.timeLeftMs, 55000);
  resumeQuestion(db, { now: t0 + 6000 });
  finalizeQuestion(db);
  ps = publicState(db);
  assert.equal(ps.question.finalized, true);
  assert.ok(ps.question.answer);
  assert.equal(ps.question.k, 0);
  assert.equal(ps.question.answering, 2);
});

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

test('медиа: картинка из JSON (data-URI) сохраняется в media-каталог и видна в состояниях', () => {
  const mediaDir = mkdtempSync(join(tmpdir(), 'dim-media-'));
  try {
    const { db, teams } = setup(3, { submit: false });
    for (const t of teams) submitJson(db, t.token, mkQuestions(t.name));
    // команда 1 переотправляет пакет с картинкой в вопросе 1
    const qs = mkQuestions(teams[0].name);
    qs[0] = { ...qs[0], image: `data:image/png;base64,${PNG_1X1.toString('base64')}` };
    const res = submitPackage(
      db,
      teams[0].token,
      { format: 'json', json: JSON.stringify({ questions: qs }) },
      { mediaDir }
    );
    assert.equal(res.mediaCount, 1);
    assert.ok(!res.warnings.some((w) => /картинк/.test(w)), res.warnings.join('; '));
    const row = db
      .prepare('SELECT media_file, media_mime, media_kind FROM questions WHERE author_team_id = ? AND round_no = 1')
      .get(teams[0].id);
    assert.match(row.media_file, /^q_[0-9a-f]{12}\.png$/);
    assert.equal(row.media_mime, 'image/png');
    assert.equal(row.media_kind, 'graphics');
    assert.ok(existsSync(join(mediaDir, row.media_file)));
    assert.deepEqual(readFileSync(join(mediaDir, row.media_file)), PNG_1X1);
    // состояния отдают mediaUrl
    startGame(db);
    const ts = teamState(db, teams[1].token);
    assert.equal(ts.question.mediaUrl, `/media/${row.media_file}`);
    assert.equal(ts.question.mediaKind, 'graphics');
    assert.equal(adminState(db).question.mediaUrl, `/media/${row.media_file}`);
    assert.equal(publicState(db).question.mediaUrl, `/media/${row.media_file}`);
    // без mediaDir — предупреждение, картинки нет
    const { db: db2, teams: teams2 } = setup(2, { submit: false });
    const res2 = submitPackage(db2, teams2[0].token, {
      format: 'json',
      json: JSON.stringify({ questions: qs }),
    });
    assert.equal(res2.mediaCount, 0);
    assert.ok(res2.warnings.some((w) => /каталог media не задан/.test(w)));
    // неподдерживаемый формат — предупреждение
    const { db: db3, teams: teams3 } = setup(1, { submit: false });
    const svgQs = mkQuestions(teams3[0].name);
    svgQs[0] = { ...svgQs[0], image: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}` };
    const res3 = submitPackage(db3, teams3[0].token, { format: 'json', json: JSON.stringify({ questions: svgQs }) }, { mediaDir });
    assert.equal(res3.mediaCount, 0);
    assert.ok(res3.warnings.some((w) => /не поддерживается/.test(w)));
  } finally {
    rmSync(mediaDir, { recursive: true, force: true });
  }
});

test('ПАС: явный отказ, можно передумать, в зачёте неверно', () => {
  const { db, teams } = setup(3);
  startGame(db);
  const ansTeam = teams[1];
  // ПАС
  submitAnswer(db, ansTeam.token, '', { pass: true });
  let st = adminState(db);
  let row = st.question.submissions.find((s) => s.teamId === ansTeam.id);
  assert.equal(row.submitted, true);
  assert.equal(row.isPass, true);
  assert.equal(row.answer, null);
  assert.equal(row.autoCorrect, false);
  let ts = teamState(db, ansTeam.token);
  assert.equal(ts.question.myPass, true);
  assert.equal(ts.question.myAnswer, null);
  // передумал — обычный ответ заменяет ПАС
  submitAnswer(db, ansTeam.token, `Ответ-${teams[0].name}-1`);
  st = adminState(db);
  row = st.question.submissions.find((s) => s.teamId === ansTeam.id);
  assert.equal(row.isPass, false);
  assert.equal(row.answer, `Ответ-${teams[0].name}-1`);
  assert.equal(row.autoCorrect, true);
  ts = teamState(db, ansTeam.token);
  assert.equal(ts.question.myPass, false);
  // снова ПАС → фиксация: неверно, k = 0
  submitAnswer(db, ansTeam.token, null, { pass: true });
  const fin = finalizeQuestion(db);
  assert.equal(fin.k, 0);
  ts = teamState(db, ansTeam.token);
  assert.equal(ts.question.myPass, true);
  assert.equal(ts.question.myCorrect, false);
  assert.equal(ts.question.myPoints, 0);
});
