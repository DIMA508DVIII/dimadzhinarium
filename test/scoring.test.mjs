import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANSWERING,
  TEAMS,
  TEAMS_MAX,
  TEAMS_MIN,
  answeringFor,
  scoreQuestion,
  scoreQuestionForTeams,
  scoringTable,
  awardQuestion,
} from '../src/scoring.mjs';

test('константы: 3…7 команд, исходно 6 → 5 отвечают', () => {
  assert.equal(TEAMS_MIN, 3);
  assert.equal(TEAMS_MAX, 7);
  assert.equal(TEAMS, 6);
  assert.equal(ANSWERING, 5);
  assert.equal(answeringFor(3), 2);
  assert.equal(answeringFor(7), 6);
  assert.throws(() => answeringFor(2), RangeError);
  assert.throws(() => answeringFor(8), RangeError);
});

test('таблица очков для 6 команд совпадает с правилами', () => {
  const expected = {
    0: { perCorrectTeam: 0, author: 0 },
    1: { perCorrectTeam: 4, author: 1 },
    2: { perCorrectTeam: 3, author: 2 },
    3: { perCorrectTeam: 2, author: 3 },
    4: { perCorrectTeam: 1, author: 4 },
    5: { perCorrectTeam: 0, author: 0 },
  };
  for (const [k, want] of Object.entries(expected)) {
    const got = scoreQuestion(Number(k));
    assert.equal(got.perCorrectTeam, want.perCorrectTeam, `k=${k}: очки игроку`);
    assert.equal(got.author, want.author, `k=${k}: очки автору`);
  }
});

test('инвариант для 3…7 команд: при 1≤k≤N−2 очки команды + автора = N−1', () => {
  for (let teams = TEAMS_MIN; teams <= TEAMS_MAX; teams += 1) {
    const answering = teams - 1;
    for (const row of scoringTable(answering)) {
      if (row.k >= 1 && row.k <= answering - 1) {
        assert.equal(row.perCorrectTeam + row.author, answering, `teams=${teams}, k=${row.k}`);
      } else {
        assert.equal(row.perCorrectTeam, 0, `teams=${teams}, k=${row.k}`);
        assert.equal(row.author, 0, `teams=${teams}, k=${row.k}`);
      }
    }
  }
});

test('3 команды (answering=2): 1 верный → 1 и 1; 0 и 2 верных → никому', () => {
  assert.deepEqual(scoreQuestionForTeams(0, 3), { correctCount: 0, perCorrectTeam: 0, author: 0, total: 0 });
  assert.deepEqual(scoreQuestionForTeams(1, 3), { correctCount: 1, perCorrectTeam: 1, author: 1, total: 2 });
  assert.deepEqual(scoreQuestionForTeams(2, 3), { correctCount: 2, perCorrectTeam: 0, author: 0, total: 0 });
});

test('7 команд (answering=6): k=1 → 5/1, k=5 → 1/5, k=6 → 0', () => {
  assert.equal(scoreQuestionForTeams(1, 7).perCorrectTeam, 5);
  assert.equal(scoreQuestionForTeams(1, 7).author, 1);
  assert.equal(scoreQuestionForTeams(5, 7).perCorrectTeam, 1);
  assert.equal(scoreQuestionForTeams(5, 7).author, 5);
  assert.equal(scoreQuestionForTeams(6, 7).total, 0);
});

test('k=0 и k=answering — никому ничего', () => {
  assert.deepEqual(scoreQuestion(0), { correctCount: 0, perCorrectTeam: 0, author: 0, total: 0 });
  assert.deepEqual(scoreQuestion(5), { correctCount: 5, perCorrectTeam: 0, author: 0, total: 0 });
});

test('некорректное k / answering — RangeError', () => {
  for (const bad of [-1, 6, 1.5, NaN, '3']) {
    assert.throws(() => scoreQuestion(bad), RangeError, `k=${String(bad)}`);
  }
  assert.throws(() => scoreQuestion(1, 1), RangeError); // teams=2 недопустимо
});

test('awardQuestion: k=1 — верная команда 4, автор 1', () => {
  const awards = awardQuestion(1, { authorTeamId: 'A', correctTeamIds: ['B'] });
  assert.deepEqual(awards, [
    { teamId: 'B', role: 'player', points: 4 },
    { teamId: 'A', role: 'author', points: 1 },
  ]);
});

test('awardQuestion: k=4 — четыре команды по 1 и автор 4', () => {
  const awards = awardQuestion(4, {
    authorTeamId: 'A',
    correctTeamIds: ['B', 'C', 'D', 'E'],
  });
  assert.equal(awards.filter((a) => a.role === 'player').length, 4);
  assert.deepEqual(awards.at(-1), { teamId: 'A', role: 'author', points: 4 });
  assert.equal(awards.reduce((s, a) => s + a.points, 0), 8);
});

test('awardQuestion: 3 команды, k=1 → по 1 очку игроку и автору', () => {
  const awards = awardQuestion(1, { authorTeamId: 'A', correctTeamIds: ['B'], answering: 2 });
  assert.deepEqual(awards, [
    { teamId: 'B', role: 'player', points: 1 },
    { teamId: 'A', role: 'author', points: 1 },
  ]);
});

test('awardQuestion: k=0 и k=answering — начислений нет', () => {
  assert.deepEqual(awardQuestion(0, { authorTeamId: 'A', correctTeamIds: [] }), []);
  assert.deepEqual(awardQuestion(5, { authorTeamId: 'A', correctTeamIds: ['B', 'C', 'D', 'E', 'F'] }), []);
});

test('awardQuestion: валидация входов', () => {
  assert.throws(() => awardQuestion(1, { correctTeamIds: ['B'] }), TypeError); // нет автора
  assert.throws(() => awardQuestion(1, { authorTeamId: 'A', correctTeamIds: [] }), RangeError); // k не совпал
  assert.throws(() => awardQuestion(1, { authorTeamId: 'A', correctTeamIds: ['A'] }), RangeError); // автор среди верных
  assert.throws(
    () => awardQuestion(2, { authorTeamId: 'A', correctTeamIds: ['B', 'B'] }),
    RangeError // дубль
  );
});

test('сумма очков за вопрос (k⋅(5−k)+k) по таблице 6 команд', () => {
  const totals = scoringTable().map((r) => r.total);
  assert.deepEqual(totals, [0, 5, 8, 9, 8, 0]);
});

test('хардкор: для 6 команд автор получает столько же, сколько верная команда', () => {
  const expected = { 0: [0, 0], 1: [4, 4], 2: [3, 3], 3: [2, 2], 4: [1, 1], 5: [0, 0] };
  for (const [k, [player, author]] of Object.entries(expected)) {
    const row = scoreQuestion(Number(k), 5, 'hardcore');
    assert.equal(row.perCorrectTeam, player, `k=${k}: игроку`);
    assert.equal(row.author, author, `k=${k}: автору`);
  }
});

test('хардкор: инвариант perCorrectTeam == author и суммы [0,8,9,8,5,0]', () => {
  assert.deepEqual(
    scoringTable(5, 'hardcore').map((r) => r.total),
    [0, 8, 9, 8, 5, 0]
  );
  for (let teams = TEAMS_MIN; teams <= TEAMS_MAX; teams += 1) {
    const answering = teams - 1;
    for (const row of scoringTable(answering, 'hardcore')) {
      if (row.k >= 1 && row.k <= answering - 1) {
        assert.equal(row.author, row.perCorrectTeam, `teams=${teams}, k=${row.k}`);
        assert.equal(row.author, answering - row.k);
      } else {
        assert.equal(row.total, 0);
      }
    }
  }
});

test('хардкор: awardQuestion(k=1) — верной команде 4 и автору 4; k=0 — никому', () => {
  assert.deepEqual(
    awardQuestion(1, { authorTeamId: 'A', correctTeamIds: ['B'], mode: 'hardcore' }),
    [
      { teamId: 'B', role: 'player', points: 4 },
      { teamId: 'A', role: 'author', points: 4 },
    ]
  );
  assert.deepEqual(awardQuestion(0, { authorTeamId: 'A', correctTeamIds: [], mode: 'hardcore' }), []);
  assert.deepEqual(
    awardQuestion(5, {
      authorTeamId: 'A',
      correctTeamIds: ['B', 'C', 'D', 'E', 'F'],
      mode: 'hardcore',
    }),
    []
  );
});

test('неизвестный режим начисления — RangeError', () => {
  assert.throws(() => scoreQuestion(1, 5, 'easy'), RangeError);
  assert.throws(
    () => awardQuestion(1, { authorTeamId: 'A', correctTeamIds: ['B'], mode: 'x' }),
    RangeError
  );
});
