#!/usr/bin/env node
// ===================================================================
//  tools/smoke_server.mjs — смоук сервера на реальных вопросах банка
//  (BINGO_TG): 6 команд × 6 вопросов (JSON-пакеты через HTTP-API),
//  старт админом, 36 вопросов с ответами по зачёту LQUIZ и шаблоном
//  k = 1..4, финал и сверка лидерборда.
//  Нужен банк вопросов LQUIZ (в репозиторий игры не входит): --bank <файл>,
//  по умолчанию ../improved/hermes_chgk.db (если проект лежит внутри LQUIZ).
//
//  Запуск: node tools/smoke_server.mjs [--packages BINGO_TG] [--seed 7] [--bank <файл>]
// ===================================================================
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/server.mjs';
import { validateQuestion } from '../src/validate_questions.mjs';
import { mulberry32, shuffleWith } from '../src/sim.mjs';
import { isAcceptedAnswer } from '../src/answer_clean.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEAMS = 6;
const ROUNDS = 6;
const ADMIN_TOKEN = 'smoke-admin';

function loadPackages(bankPath, packageId, seed) {
  if (!existsSync(bankPath)) {
    throw new Error(
      `банк вопросов не найден: ${bankPath}\n` +
        'Укажите файл банка LQUIZ (SQLite с представлением v_bank_playable): --bank <путь>'
    );
  }
  const db = new DatabaseSync(bankPath);
  const rows = db
    .prepare(
      `SELECT question_text, answer, accepted_answers, rejected_answers, comment, needs_media
       FROM v_bank_playable WHERE package_id = ? ORDER BY question_key`
    )
    .all(packageId);
  db.close();
  const shuffled = shuffleWith(mulberry32(seed), rows);
  const valid = [];
  for (const row of shuffled) {
    if (Number(row.needs_media) === 1) continue;
    const answer = String(row.answer ?? '').trim();
    if (answer.length < 2 || answer.length > 80) continue;
    const text = String(row.question_text ?? '').trim();
    if (/https?:\/\/|\.(?:jpe?g|png|webp|gif)\b/i.test(text)) continue;
    if (text.length < 15 || text.length > 800) continue;
    const q = {
      text,
      answer,
      accepted_answers: row.accepted_answers ?? null,
      rejected_answers: row.rejected_answers ?? null,
      commentary: row.comment ?? null,
    };
    if (validateQuestion(q).length > 0) continue;
    valid.push(q);
  }
  const need = TEAMS * ROUNDS;
  if (valid.length < need) throw new Error(`в колоде ${packageId} только ${valid.length} пригодных вопросов (нужно ${need})`);
  return Array.from({ length: TEAMS }, (_, i) => ({
    team: `Бот-${i + 1}`,
    questions: valid.slice(i * ROUNDS, (i + 1) * ROUNDS),
  }));
}

const args = process.argv.slice(2);
const getArg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const packageId = getArg('packages', 'BINGO_TG');
const seed = Number(getArg('seed', 7));
const BANK = getArg('bank', join(__dirname, '..', '..', 'improved', 'hermes_chgk.db'));

const packages = loadPackages(BANK, packageId, seed);
const app = createApp({ dbPath: ':memory:', adminToken: ADMIN_TOKEN });
await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${app.server.address().port}`;
const admin = { 'x-admin-token': ADMIN_TOKEN };

async function call(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
  return data;
}

try {
  console.log(`=== смоук сервера Димаджинариума: ${packageId} × ${TEAMS} команд ===`);
  const teams = [];
  for (const pkg of packages) {
    const joined = await call('/api/join', { method: 'POST', body: { name: pkg.team } });
    teams.push({ ...joined.team, token: joined.token });
    const res = await call('/api/team/package', {
      method: 'POST',
      headers: { 'x-team-token': joined.token },
      body: { format: 'json', json: JSON.stringify(pkg) },
    });
    if (res.questionsCount !== ROUNDS) throw new Error('пакет принят не полностью');
  }
  const lobby = await call('/api/admin/state', { headers: admin });
  if (!lobby.canStart) throw new Error(`canStart=false: ${lobby.startHint}`);
  await call('/api/admin/start', { method: 'POST', headers: admin, body: { mode: 'normal' } });
  console.log(`команд: ${teams.length}, пакетов: ${lobby.teams.filter((t) => t.submitted).length}, canStart: ${lobby.canStart}`);

  const expected = Object.fromEntries(teams.map((t) => [t.id, 0]));
  const kDist = {};
  // варианты верного ответа, которые сервер засчитает по зачёту LQUIZ
  // (в bank-ответах запятая — разделитель альтернатив, как в LQUIZ)
  const correctVariants = (q) => {
    const out = [];
    const add = (c) => {
      const text = String(c ?? '').trim();
      if (text && !out.includes(text) && isAcceptedAnswer(text, q.answer, q.accepted_answers, q.rejected_answers)) {
        out.push(text);
      }
    };
    if (q.accepted_answers) q.accepted_answers.split(';').forEach((s) => add(s));
    q.answer.split(/[,;]/).forEach((s) => add(s));
    add(q.answer);
    return out;
  };
  for (let n = 0; n < TEAMS * ROUNDS; n += 1) {
    const st = await call('/api/admin/state', { headers: admin });
    const q = st.question;
    const k = 1 + (n % 4); // 1..4 из 5 отвечающих
    const answering = q.submissions.map((s) => s.teamId);
    const variants = correctVariants(q);
    for (let i = 0; i < answering.length; i += 1) {
      const token = teams.find((t) => t.id === answering[i]).token;
      let answerText = 'Неверно';
      if (i < k) {
        // чередуем основной ответ и допустимый зачёт (проверка isAcceptedAnswer на сервере)
        answerText = variants[i % variants.length];
      }
      await call('/api/team/answer', { method: 'POST', headers: { 'x-team-token': token }, body: { answer: answerText } });
    }
    const fin = await call('/api/admin/finalize', { method: 'POST', headers: admin, body: {} });
    if (fin.k !== k) throw new Error(`вопрос ${n + 1}: k=${fin.k}, ожидали ${k}`);
    kDist[k] = (kDist[k] || 0) + 1;
    for (const a of fin.awards) expected[a.teamId] += a.points;
    const nxt = await call('/api/admin/next', { method: 'POST', headers: admin, body: {} });
    if (n === TEAMS * ROUNDS - 1 && !nxt.finished) throw new Error('игра не завершилась');
  }

  const finalState = await call('/api/admin/state', { headers: admin });
  if (finalState.game.status !== 'finished') throw new Error(`статус ${finalState.game.status}`);
  const total = finalState.leaderboard.reduce((s, r) => s + r.points, 0);
  const expTotal = Object.values(expected).reduce((s, v) => s + v, 0);
  for (const row of finalState.leaderboard) {
    if (row.points !== expected[row.teamId]) throw new Error(`очки ${row.name}: ${row.points} != ${expected[row.teamId]}`);
  }
  if (total !== expTotal) throw new Error('сумма очков не сошлась');
  console.log(`вопросов: ${TEAMS * ROUNDS}, k-распределение: ${JSON.stringify(kDist)}`);
  console.log('лидерборд (normal):');
  finalState.leaderboard.forEach((r, i) => console.log(`  ${i + 1}. ${r.name.padEnd(10)} ${r.points}`));
  console.log(`✅ смоук пройден: статус ${finalState.game.status}, сумма очков ${total} == ${expTotal}`);
} finally {
  app.server.close();
}
