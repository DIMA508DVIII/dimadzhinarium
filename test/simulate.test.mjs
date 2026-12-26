import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTeamOptions, mulberry32, simulateGame } from '../src/sim.mjs';

function mkTeams(n, rounds = 1) {
  return Array.from({ length: n }, (_, i) => ({
    team: `T${i}`,
    questions: Array.from({ length: rounds }, (_, r) => ({
      text: `Вопрос команды ${i} номер ${r + 1}?`,
      answer: 'Ответ',
      accepted_answers: null,
      rejected_answers: null,
    })),
  }));
}

test('sim: k=1 при 6 командах → normal 4/1, hardcore 4/4', async () => {
  const teams = mkTeams(6, 1);
  const res = await simulateGame({
    teams,
    rounds: 1,
    seed: 1,
    answerFn: ({ teamIndex, slot }) => (slot === 0 && teamIndex === 1 ? 'Ответ' : null),
  });
  assert.equal(res.rows.length, 6);
  const first = res.rows[0];
  assert.equal(first.k, 1);
  assert.deepEqual(first.awards.normal, [
    { teamId: 'T1', role: 'player', points: 4 },
    { teamId: 'T0', role: 'author', points: 1 },
  ]);
  assert.deepEqual(first.awards.hardcore, [
    { teamId: 'T1', role: 'player', points: 4 },
    { teamId: 'T0', role: 'author', points: 4 },
  ]);
  assert.equal(res.totals.normal.T1, 4);
  assert.equal(res.totals.normal.T0, 1);
  assert.equal(res.totals.hardcore.T0, 4);
  assert.equal(res.totals.normal.T2, 0);
});

test('sim: все ответили верно (k=answering) и никто (k=0) — очков нет', async () => {
  const teams = mkTeams(6, 1);
  const all = await simulateGame({
    teams,
    rounds: 1,
    seed: 1,
    answerFn: ({ teamIndex, slot }) => (teamIndex === slot ? null : 'Ответ'),
  });
  assert.ok(all.rows.every((r) => r.k === 5 && r.awards.normal.length === 0));
  assert.ok(Object.values(all.totals.normal).every((p) => p === 0));

  const none = await simulateGame({ teams, rounds: 1, seed: 1, answerFn: () => null });
  assert.ok(none.rows.every((r) => r.k === 0 && r.awards.hardcore.length === 0));
  assert.ok(Object.values(none.totals.hardcore).every((p) => p === 0));
});

test('sim: зачёт LQUIZ — ответ по зачёту (ФИО вместо фамилии)', async () => {
  const teams = mkTeams(3, 1);
  teams[0].questions[0] = {
    text: 'Кто написал «Евгения Онегина»?',
    answer: 'Пушкин',
    accepted_answers: 'Пушкин; Александр Сергеевич Пушкин',
    rejected_answers: null,
  };
  const res = await simulateGame({
    teams,
    rounds: 1,
    seed: 1,
    answerFn: ({ slot, teamIndex }) =>
      slot === 0 && teamIndex === 1 ? 'александр сергеевич пушкин' : null,
  });
  assert.equal(res.rows[0].k, 1);
});

test('sim: синтетика детерминирована по seed', async () => {
  const teams = mkTeams(6, 2);
  const a = await simulateGame({ teams, rounds: 2, seed: 42, answerer: 'synthetic', p: 0.5 });
  const b = await simulateGame({ teams, rounds: 2, seed: 42, answerer: 'synthetic', p: 0.5 });
  assert.deepEqual(a.kDist, b.kDist);
  assert.deepEqual(a.totals.normal, b.totals.normal);
  assert.equal(a.rows.length, 12);
});

test('buildTeamOptions: верный вариант + 3 дистрактора, без дублей', () => {
  const rnd = mulberry32(1);
  const pool = ['Лондон', 'Париж', 'Берлин', 'Мадрид', 'Рим', 'Вена', 'Прага', 'Киев'];
  const opts = buildTeamOptions({ answer: 'Калининград.' }, pool, rnd);
  assert.equal(opts.length, 4);
  assert.ok(opts.includes('Калининград'));
  assert.equal(new Set(opts).size, 4);
});

test('sim: llm-free — свободный ответ засчитывается по зачёту LQUIZ', async () => {
  const teams = mkTeams(3, 1);
  teams[0].questions[0] = {
    text: 'Кто написал «Евгения Онегина»?',
    answer: 'Пушкин',
    accepted_answers: 'Пушкин; Александр Сергеевич Пушкин',
    rejected_answers: null,
  };
  const res = await simulateGame({
    teams,
    rounds: 1,
    seed: 1,
    answerer: 'llm-free',
    askFree: async () => ({ text: 'Александр Сергеевич Пушкин', raw: '', ms: 1 }),
  });
  assert.equal(res.rows[0].k, 2); // оба отвечающих дали верный ответ (k = answering → 0 очков)
  assert.equal(res.rows[0].awards.normal.length, 0);

  const pass = await simulateGame({
    teams,
    rounds: 1,
    seed: 1,
    answerer: 'llm-free',
    askFree: async () => ({ text: null, raw: 'ПАС', ms: 1 }),
  });
  assert.ok(pass.rows.every((r) => r.k === 0));
  assert.ok(Object.values(pass.totals.normal).every((p) => p === 0));
});
