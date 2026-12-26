import test from 'node:test';
import assert from 'node:assert/strict';
import { ANSWERING, TEAMS, scoreQuestion, scoringTable, awardQuestion } from '../src/scoring.mjs';

test('константы: 6 команд, 5 отвечают', () => {
  assert.equal(TEAMS, 6);
  assert.equal(ANSWERING, 5);
});

test('таблица очков совпадает с правилами', () => {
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

test('инвариант: при 1≤k≤4 очки верной команды + очки автора = 5', () => {
  for (const row of scoringTable()) {
    if (row.k >= 1 && row.k <= 4) {
      assert.equal(row.perCorrectTeam + row.author, 5, `k=${row.k}`);
    }
  }
});

test('k=0 и k=5 — никому ничего', () => {
  assert.deepEqual(scoreQuestion(0), { correctCount: 0, perCorrectTeam: 0, author: 0, total: 0 });
  assert.deepEqual(scoreQuestion(5), { correctCount: 5, perCorrectTeam: 0, author: 0, total: 0 });
});

test('некорректное k — RangeError', () => {
  for (const bad of [-1, 6, 1.5, NaN, '3']) {
    assert.throws(() => scoreQuestion(bad), RangeError, `k=${String(bad)}`);
  }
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

test('awardQuestion: k=0 и k=5 — начислений нет', () => {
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

test('сумма очков за вопрос (k⋅(5−k)+k) по таблице', () => {
  const totals = scoringTable().map((r) => r.total);
  assert.deepEqual(totals, [0, 5, 8, 9, 8, 0]);
});
