#!/usr/bin/env node
// ===================================================================
//  tools/simulate_game.mjs — тест-прогон «Димаджинариума»: 6 ботов,
//  каждый берёт 6 вопросов из своей колоды банка LQUIZ (Морошка, Круг…).
//
//  Что делает:
//    1) берёт из банка вопросов LQUIZ (SQLite с v_bank_playable; путь —
//       --bank <файл>, по умолчанию ../improved/hermes_chgk.db рядом с
//       проектом, т.е. при работе внутри репозитория LQUIZ) по 6 пригодных
//       вопросов на колоду (детерминированный шаффл по seed);
//    2) играет 6 раундов: в раунде r слот i — вопрос №r команды i;
//       на вопрос отвечают остальные N−1 ботов;
//    3) считает очки по правилам (normal и hardcore, src/scoring.mjs),
//       зачёт — isAcceptedAnswer (LQUIZ);
//    4) печатает таблицу, k-распределение и лидерборд; по --db пишет
//       партию в SQLite (schema.sql).
//
//  Ответчик: --answerer synthetic (по вероятности p) | llm (4 варианта,
//  qwen38-2b на llama.cpp; --base-url, --model, --facts) | llm-free
//  (свободный ответ без вариантов, проверка зачётом isAcceptedAnswer).
//
//  --db <файл> — отдельная БД для прогона: таблицы teams/games этого файла
//  перезаписываются (не указывать на рабочую БД сервера).
//
//  Пример:
//    node tools/simulate_game.mjs --answerer synthetic --p 0.5
//    node tools/simulate_game.mjs --answerer llm --model qwen38-2b \
//      --base-url http://127.0.0.1:18082/v1 --facts /путь/facts.json
//    node tools/simulate_game.mjs --packages MOROSHKA,KRUG_SET,BINGO_TG,BALKAN_2,MC_SET,SBR_4
// ===================================================================
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { validateQuestion } from '../src/validate_questions.mjs';
import { normalizeAnswer } from '../src/answer_clean.mjs';
import { simulateGame, mulberry32, shuffleWith } from '../src/sim.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// банк вопросов LQUIZ (в этот репозиторий не входит): --bank <файл>;
// по умолчанию — ../improved/hermes_chgk.db (если проект лежит внутри LQUIZ)
const BANK = join(__dirname, '..', '..', 'improved', 'hermes_chgk.db');
const SCHEMA = join(__dirname, '..', 'schema.sql');
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

const SYSTEM_PROMPT =
  'Ты игрок команды на турнире «Что? Где? Когда?» (спортивное ЧГК). ' +
  'Тебе дают вопрос и варианты ответа, ты выбираешь один. ' +
  'Отвечай строго одной латинской буквой — без слов, пояснений и знаков препинания. ' +
  'Если ни один вариант не подходит — ответь ПАС.';

const SYSTEM_PROMPT_FREE =
  'Ты игрок команды на турнире «Что? Где? Когда?» (спортивное ЧГК). ' +
  'Отвечай коротко: только сам ответ, без пояснений и без кавычек. ' +
  'Если не знаешь — напиши ПАС.';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const eq = key.indexOf('=');
    if (eq >= 0) {
      out[key.slice(0, eq)] = key.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function loadTeamQuestions(bankPath, packages, seed, rounds) {
  const db = new DatabaseSync(bankPath);
  const titles = new Map(
    db.prepare('SELECT package_id, title FROM packages').all().map((r) => [r.package_id, r.title])
  );
  const counts = new Map();
  for (const pkg of packages) counts.set(pkg, (counts.get(pkg) || 0) + 1);
  const validByPkg = new Map();
  const used = new Map();
  const teams = [];
  for (const pkg of packages) {
    if (!validByPkg.has(pkg)) {
      const rows = db
        .prepare(
          `SELECT question_text, answer, accepted_answers, rejected_answers, comment, needs_media
           FROM v_bank_playable WHERE package_id = ? ORDER BY question_key`
        )
        .all(pkg);
      const shuffled = shuffleWith(mulberry32(seed), rows);
      const valid = [];
      for (const row of shuffled) {
        if (Number(row.needs_media) === 1) continue; // без картинки не ответить
        const answer = String(row.answer ?? '').trim();
        if (answer.length < 2 || answer.length > 80) continue;
        const text = String(row.question_text ?? '').trim();
        // медиа-вопросы (ссылки/картинки/раздатка в тексте) в текстовый тест не берём
        if (/https?:\/\/|\.(?:jpe?g|png|webp|gif)\b/i.test(text)) continue;
        if (text.length < 15 || text.length > 800) continue;
        const q = {
          text: String(row.question_text ?? '').trim(),
          answer,
          accepted_answers: row.accepted_answers ?? null,
          rejected_answers: row.rejected_answers ?? null,
          commentary: row.comment ?? null,
        };
        if (validateQuestion(q).length > 0) continue;
        valid.push(q);
      }
      validByPkg.set(pkg, valid);
      used.set(pkg, 0);
    }
    const valid = validByPkg.get(pkg);
    const start = used.get(pkg);
    const picked = valid.slice(start, start + rounds);
    if (picked.length < rounds) {
      throw new Error(
        `в колоде ${pkg} не хватает пригодных вопросов: нужно ${rounds}, осталось ${picked.length}`
      );
    }
    used.set(pkg, start + rounds);
    const title = titles.get(pkg) || pkg;
    const repeat = counts.get(pkg) > 1;
    const teamName = repeat ? `${title} #${used.get(pkg) / rounds}` : title;
    teams.push({ team: teamName, packageId: pkg, questions: picked });
  }
  db.close();
  return teams;
}

function makeAsk({ baseUrl, model, apiKey, timeout, factsCount }) {
  const stats = { calls: 0, ok: 0, passed: 0, errors: 0, ms: [] };
  const ask = async (questionText, options, facts) => {
    const lines = options.map((o, i) => `${LETTERS[i]}) ${o}`).join('\n');
    const evidence =
      facts && facts.length
        ? `\nСправочные факты (могут быть не про этот вопрос):\n${facts.map((f) => `- ${f}`).join('\n')}\n`
        : '';
    const user =
      `Вопрос турнира «Что? Где? Когда?»:\n${questionText}\n${evidence}\n` +
      `Варианты ответа:\n${lines}\n\n` +
      'Выбери ровно один вариант, который считаешь правильным. ' +
      'Если не знаешь — ответь ПАС. Ответ — одна латинская буква без пояснений.';
    const started = Date.now();
    stats.calls += 1;
    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          stream: false,
          temperature: 0,
          max_tokens: 8,
          chat_template_kwargs: { enable_thinking: false },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: user },
          ],
        }),
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const text = String(data.choices?.[0]?.message?.content ?? '');
      const ms = Date.now() - started;
      stats.ms.push(ms);
      if (/пас|pass/i.test(text)) {
        stats.passed += 1;
        return { index: -1, raw: text, ms };
      }
      const m = text.toUpperCase().match(/\b([A-Z])\b/);
      if (m) {
        const idx = LETTERS.indexOf(m[1]);
        if (idx >= 0 && idx < options.length) {
          stats.ok += 1;
          return { index: idx, raw: text, ms };
        }
      }
      const normTextAns = normalizeAnswer(text.replace(/^[A-Z][).:]\s*/i, ''));
      const idx = options.findIndex((o) => normalizeAnswer(o) === normTextAns);
      if (idx >= 0) {
        stats.ok += 1;
        return { index: idx, raw: text, ms };
      }
      return { index: null, raw: text, ms };
    } catch (error) {
      stats.errors += 1;
      return { index: null, raw: `ERR ${error.message}`, ms: Date.now() - started };
    }
  };
  ask.stats = stats;
  return ask;
}

function makeAskFree({ baseUrl, model, apiKey, timeout }) {
  const stats = { calls: 0, ok: 0, passed: 0, errors: 0, ms: [] };
  const askFree = async (questionText, facts) => {
    const evidence =
      facts && facts.length
        ? `\nСправочные факты (могут быть не про этот вопрос):\n${facts.map((f) => `- ${f}`).join('\n')}\n`
        : '';
    const user =
      `Вопрос турнира «Что? Где? Когда?»:\n${questionText}\n${evidence}\n` +
      'Дай ответ: одна строка, только сам ответ, без пояснений и кавычек. Если не знаешь — напиши ПАС.';
    const started = Date.now();
    stats.calls += 1;
    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          stream: false,
          temperature: 0,
          max_tokens: 32,
          chat_template_kwargs: { enable_thinking: false },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT_FREE },
            { role: 'user', content: user },
          ],
        }),
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const raw = String(data.choices?.[0]?.message?.content ?? '');
      const ms = Date.now() - started;
      stats.ms.push(ms);
      const text = raw
        .replace(/^\s*(?:ответ|answer)\s*[:\-]\s*/i, '')
        .replace(/^[«"'`]+|[»"'`]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text || /^(пас|pass|не знаю|неизвестно|затрудняюсь)/i.test(text)) {
        stats.passed += 1;
        return { text: null, raw, ms };
      }
      stats.ok += 1;
      return { text, raw, ms };
    } catch (error) {
      stats.errors += 1;
      return { text: null, raw: `ERR ${error.message}`, ms: Date.now() - started };
    }
  };
  askFree.stats = stats;
  return askFree;
}

function writeDb(dbPath, { teams, rows, mode }) {
  const db = new DatabaseSync(dbPath);
  db.exec(readFileSync(SCHEMA, 'utf8'));
  db.exec('BEGIN');
  const gameId = `SIM-${mode}`;
  db.prepare('DELETE FROM score_events WHERE game_id = ?').run(gameId);
  db.prepare('DELETE FROM questions WHERE game_id = ?').run(gameId);
  db.prepare('DELETE FROM games WHERE id = ?').run(gameId);
  db.prepare('DELETE FROM teams').run();
  db.prepare('INSERT INTO games (id, status, team_count, scoring_mode) VALUES (?, ?, ?, ?)').run(
    gameId,
    'finished',
    teams.length,
    mode
  );
  const teamIds = new Map();
  teams.forEach((t, i) => {
    const res = db.prepare('INSERT INTO teams (name, is_bot, position) VALUES (?, 1, ?)').run(t.team, i);
    teamIds.set(t.team, Number(res.lastInsertRowid));
  });
  const qIds = new Map();
  for (const row of rows) {
    const authorIdx = row.slot - 1;
    const question = teams[authorIdx].questions[row.round - 1];
    const res = db
      .prepare(
        `INSERT INTO questions (game_id, author_team_id, round_no, slot_no, text, answer,
           accepted_answers, rejected_answers, commentary, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved')`
      )
      .run(
        gameId,
        teamIds.get(teams[authorIdx].team),
        row.round,
        authorIdx,
        question.text,
        question.answer,
        question.accepted_answers,
        question.rejected_answers,
        question.commentary
      );
    const qid = Number(res.lastInsertRowid);
    qIds.set(`${row.round}:${authorIdx}`, qid);
    for (const sub of row.submissions) {
      db.prepare(
        'INSERT INTO submissions (question_id, team_id, answer_raw, is_correct, submitted_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)'
      ).run(qid, teamIds.get(sub.team), sub.answer, sub.correct ? 1 : 0);
    }
    for (const a of row.awards[mode]) {
      db.prepare(
        `INSERT INTO score_events (game_id, question_id, team_id, role, points, correct_count)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(gameId, qid, teamIds.get(a.teamId), a.role, a.points, row.k);
    }
  }
  db.exec('COMMIT');
  const totals = db.prepare('SELECT team_id, name, points FROM v_team_totals ORDER BY points DESC, name').all();
  db.close();
  return { gameId, totals };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const packages = String(
    args.packages || 'BALKAN_2,BELARUS_MIRROR,BINGO_TG,KRUG_SET,MC_SET,MOROSHKA'
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const seed = Number(args.seed ?? 7);
  const rounds = Number(args.rounds ?? 6);
  const answerer = String(args.answerer || 'synthetic');
  const p = Number(args.p ?? 0.5);
  const bank = args.bank || BANK;
  if (!existsSync(bank)) {
    throw new Error(
      `банк вопросов не найден: ${bank}\n` +
        'Укажите файл банка LQUIZ (SQLite с представлением v_bank_playable): --bank <путь>'
    );
  }

  const teams = loadTeamQuestions(bank, packages, seed, rounds);
  console.log('=== Димаджинариум: тест ботами ===');
  console.log(`колоды: ${packages.join(', ')}`);
  console.log(`команд: ${teams.length}, раундов: ${rounds}, вопросов: ${teams.length * rounds}`);
  const llmLabel =
    answerer === 'llm' || answerer === 'llm-free'
      ? `llm${answerer === 'llm-free' ? '-free' : ''} ${args.model || 'qwen38-2b'} @ ${args['base-url'] || 'http://127.0.0.1:18082/v1'}`
      : `synthetic p=${p}`;
  console.log(`ответчик: ${llmLabel} (seed=${seed})`);
  if (answerer === 'llm' || answerer === 'llm-free') {
    const free = answerer === 'llm-free';
    let factsMap = null;
    if (args.facts && args.facts !== true) {
      factsMap = JSON.parse(readFileSync(args.facts, 'utf8'));
      console.log(`факты: ${Object.keys(factsMap).length} вопросов (${args.facts})`);
    }
    const cfg = {
      baseUrl: args['base-url'] || 'http://127.0.0.1:18082/v1',
      model: args.model || 'qwen38-2b',
      apiKey: args['api-key'] || 'local',
      timeout: Number(args['max-wait-ms'] ?? 15000),
    };
    const ask = free ? makeAskFree(cfg) : makeAsk(cfg);
    const started = Date.now();
    const sim = await simulateGame(
      free
        ? { teams, rounds, seed, answerer: 'llm-free', askFree: ask, factsMap }
        : { teams, rounds, seed, answerer: 'llm', ask, factsMap }
    );
    const ms = Date.now() - started;
    report(sim, teams, { ask, ms });
    if (args.db && args.db !== true) {
      const { gameId, totals } = writeDb(args.db, { teams, rows: sim.rows, mode: 'normal' });
      const ok = Object.entries(sim.totals.normal).every(([name, pts]) => {
        const row = totals.find((t) => t.name === name);
        return row && row.points === pts;
      });
      console.log(`\nSQLite ${args.db}: игра ${gameId}, v_team_totals == расчёт: ${ok ? '✅' : '❌'}`);
    }
  } else {
    const sim = await simulateGame({ teams, rounds, seed, answerer: 'synthetic', p });
    report(sim, teams, {});
    if (args.db && args.db !== true) {
      const { gameId, totals } = writeDb(args.db, { teams, rows: sim.rows, mode: 'normal' });
      const ok = Object.entries(sim.totals.normal).every(([name, pts]) => {
        const row = totals.find((t) => t.name === name);
        return row && row.points === pts;
      });
      console.log(`\nSQLite ${args.db}: игра ${gameId}, v_team_totals == расчёт: ${ok ? '✅' : '❌'}`);
    }
  }
}

function report(sim, teams, { ask, ms } = {}) {
  const { rows, totals, kDist, answering } = sim;
  let round = 0;
  for (const row of rows) {
    if (row.round !== round) {
      round = row.round;
      console.log(`\n--- Раунд ${round} ---`);
    }
    const a = row.awards.normal;
    const authorPts = a.find((x) => x.role === 'author')?.points ?? 0;
    const playerPts = a.find((x) => x.role === 'player')?.points ?? 0;
    const q = row.question.replace(/\s+/g, ' ').slice(0, 55);
    console.log(
      ` ${row.slot}. ${row.author.padEnd(28)} k=${row.k}/${answering} · ` +
        (row.k >= 1 && row.k <= answering - 1
          ? `верным ${playerPts}, автору ${authorPts}`
          : 'очков нет') +
        ` · «${q}…»`
    );
  }
  console.log('\n=== k-распределение (верных из ' + answering + ') ===');
  console.log(kDist.map((n, k) => `k=${k}: ${n}`).join(' · '));

  console.log('\n=== Лидерборд ===');
  const names = teams.map((t) => t.team);
  const order = [...names].sort(
    (a, b) => totals.normal[b] - totals.normal[a] || totals.hardcore[b] - totals.hardcore[a]
  );
  console.log('  команда                       normal  hardcore');
  order.forEach((name, i) => {
    console.log(
      `${String(i + 1).padStart(2)}. ${name.padEnd(30)}${String(totals.normal[name]).padStart(5)}${String(totals.hardcore[name]).padStart(10)}`
    );
  });

  if (ask) {
    const s = ask.stats;
    const avg = s.ms.length ? Math.round(s.ms.reduce((x, y) => x + y, 0) / s.ms.length) : 0;
    console.log(
      `\nLLM: вызовов ${s.calls}, ответов ${s.ok}, пасов ${s.passed}, ошибок ${s.errors}, средняя ${avg} мс` +
        (ms ? `, всего ${(ms / 1000).toFixed(1)} с` : '')
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
