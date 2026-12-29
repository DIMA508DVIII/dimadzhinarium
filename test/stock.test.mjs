import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { createApp } from '../src/server.mjs';
import {
  dealStockPackage,
  importStock,
  stockFileFromEnv,
  stockInfo,
  DEFAULT_STOCK_FILE,
  STOCK_MEDIA_RE,
} from '../src/stock.mjs';
import { joinTeam, startGame, submitPackage, teamState, adminState } from '../src/game.mjs';

function validQuestions(dir, count, prefix = 'Q') {
  return Array.from({ length: count }, (_, i) => ({
    key: `${prefix}${i + 1}`,
    text: `${prefix}${i + 1}: какой предмет загадан в этом вопросе про старинную загадку номер ${i + 1}?`,
    answer: `Предмет-${prefix}${i + 1}`,
  }));
}

function writeStock(dir, questions, pkg = 'TEST_STOCK') {
  const path = join(dir, 'stock.json');
  writeFileSync(path, JSON.stringify({ package: pkg, questions }), 'utf8');
  return path;
}

const call = async (base, path, { method = 'GET', body, headers = {} } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
};

test('импорт запаса: годные берутся, «или»/короткий текст отбрасываются, повтор заменяет', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dim-stock-'));
  try {
    const db = openDb(':memory:');
    const qs = validQuestions(dir, 8);
    qs.push({ key: 'bad1', text: 'Очень длинный вопрос, но ответ с «или» внутри зачёта?', answer: 'Ответ', accepted_answers: 'Первый или Второй' });
    qs.push({ key: 'bad2', text: 'Коротко?', answer: 'Да' });
    const file = writeStock(dir, qs);
    let res = importStock(db, file);
    assert.equal(res.available, true);
    assert.equal(res.package, 'TEST_STOCK');
    assert.equal(res.imported, 8);
    assert.equal(res.skipped, 2);
    assert.equal(res.skippedMedia, 0);
    assert.equal(stockInfo(db).count, 8);
    // повторный импорт заменяет пакет, а не дублирует
    res = importStock(db, file);
    assert.equal(res.imported, 8);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM stock_questions').get().c, 8);
    // нет файла → available false, ошибка
    res = importStock(db, join(dir, 'nope.json'));
    assert.equal(res.available, false);
    assert.ok(res.error);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('реальный запас BINGO_TG: 176 годных из 212 (3 «или» + 33 с картинкой-раздаткой), сложность ~3.25', () => {
  const db = openDb(':memory:');
  const res = importStock(db, DEFAULT_STOCK_FILE);
  assert.equal(res.available, true, res.error);
  assert.equal(res.package, 'BINGO_TG');
  assert.equal(res.imported, 176);
  assert.equal(res.skipped, 3);
  assert.equal(res.skippedMedia, 33);
  const info = stockInfo(db);
  assert.equal(info.count, 176);
  assert.ok(info.avgDifficulty > 3.0 && info.avgDifficulty < 3.5, `avg ${info.avgDifficulty}`);
  // ни один вопрос запаса не ссылается на отсутствующую картинку
  const withMedia = db
    .prepare('SELECT text FROM stock_questions')
    .all()
    .filter((r) => STOCK_MEDIA_RE.test(r.text)).length;
  assert.equal(withMedia, 0);
  const bad = db
    .prepare("SELECT COUNT(*) AS c FROM stock_questions WHERE answer IS NULL OR TRIM(answer) = ''")
    .get().c;
  assert.equal(bad, 0);
  db.close();
});

test('dealStockPackage: 3 команды получают по 6 разных вопросов, без пересечений, старт возможен', () => {
  const db = openDb(':memory:');
  importStock(db, DEFAULT_STOCK_FILE);
  const tokens = ['Альфа', 'Бета', 'Гамма'].map((name) => joinTeam(db, name, 'main').token);
  const dealt = tokens.map((token) => dealStockPackage(db, token));
  for (const d of dealt) {
    assert.equal(d.dealt, true, JSON.stringify(d));
    assert.equal(d.source, 'stock:BINGO_TG');
    assert.equal(d.questionsCount, 6);
  }
  const texts = [];
  for (const token of tokens) {
    const st = teamState(db, token);
    assert.equal(st.package.submitted, true);
    assert.equal(st.package.source, 'stock:BINGO_TG');
    assert.equal(st.package.questionsCount, 6);
    const pkg = JSON.parse(st.package.json);
    assert.equal(pkg.team, st.team.name);
    assert.equal(pkg.questions.length, 6);
    texts.push(...pkg.questions.map((q) => q.text));
  }
  assert.equal(new Set(texts).size, 18, 'вопросы команд не должны пересекаться');
  const adm = adminState(db, 'main');
  assert.equal(adm.canStart, true);
  assert.equal(adm.teams.every((t) => t.source === 'stock:BINGO_TG'), true);
  // повторная выдача уже сытой команде ничего не меняет
  const again = dealStockPackage(db, tokens[0]);
  assert.equal(again.dealt, false);
  assert.equal(again.reason, 'already-submitted');
  const game = startGame(db, {}, 'main');
  assert.equal(game.status, 'playing');
  db.close();
});

test('команда может заменить выданный пакет своим', () => {
  const db = openDb(':memory:');
  importStock(db, DEFAULT_STOCK_FILE);
  const { token } = joinTeam(db, 'Своя', 'main');
  assert.equal(dealStockPackage(db, token).dealt, true);
  const own = Array.from({ length: 6 }, (_, i) => ({
    text: `Собственный вопрос номер ${i + 1} команды «Своя»: что загадано в этой шараде?`,
    answer: `Своё-${i + 1}`,
  }));
  submitPackage(db, token, { format: 'json', json: JSON.stringify({ team: 'Своя', questions: own }) }, { bank: null });
  const st = teamState(db, token);
  assert.equal(st.package.submitted, true);
  assert.equal(st.package.source, null);
  assert.equal(st.package.questionsCount, 6);
  const pkg = JSON.parse(st.package.json);
  assert.deepEqual(pkg.questions.map((q) => q.text), own.map((q) => q.text));
  db.close();
});

test('выдача запаса не повторяет вопросы, уже присланные в комнату', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dim-stock-x-'));
  try {
    const db = openDb(':memory:');
    const qs = validQuestions(dir, 14, 'X');
    importStock(db, writeStock(dir, qs));
    const a = joinTeam(db, 'Первая', 'main');
    // команда A присылает свой пакет из 6 вопросов, совпадающих с запасом
    const own = qs.slice(0, 6).map((q) => ({ text: q.text, answer: q.answer }));
    submitPackage(db, a.token, { format: 'json', json: JSON.stringify({ questions: own }) }, { bank: null });
    const b = joinTeam(db, 'Вторая', 'main');
    const dealt = dealStockPackage(db, b.token);
    assert.equal(dealt.dealt, true, JSON.stringify(dealt));
    const bPkg = JSON.parse(teamState(db, b.token).package.json);
    const ownTexts = new Set(own.map((q) => q.text));
    for (const q of bPkg.questions) {
      assert.equal(ownTexts.has(q.text), false, 'выданный вопрос пересекается с пакетом первой команды');
    }
    // 14 − 6 = 8 свободных, хватило на 6; осталось 2 → следующей команде не хватит
    const c = joinTeam(db, 'Третья', 'main');
    const dealtC = dealStockPackage(db, c.token);
    assert.equal(dealtC.dealt, false);
    assert.equal(dealtC.reason, 'not-enough');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP: /api/join выдаёт пакет из запаса, health/state показывают запас; stockFile=null отключает', async () => {
  const app = createApp({
    dbPath: ':memory:',
    adminToken: 'stock-admin',
    bankPath: null,
    stockFile: DEFAULT_STOCK_FILE,
    tickMs: 50,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const health = await call(base, '/api/health');
    assert.deepEqual(health.data.stock, { package: 'BINGO_TG', count: 176 });

    const j1 = await call(base, '/api/join', { method: 'POST', body: { name: 'Альфа' } });
    assert.equal(j1.status, 200);
    assert.deepEqual(j1.data.stockPackage, { source: 'stock:BINGO_TG', questionsCount: 6 });
    const st1 = await call(base, '/api/team/state', { headers: { 'x-team-token': j1.data.token } });
    assert.equal(st1.data.package.submitted, true);
    assert.equal(st1.data.package.source, 'stock:BINGO_TG');
    assert.equal(st1.data.package.questionsCount, 6);
    assert.ok(st1.data.package.json.length > 500);
    assert.equal(JSON.parse(st1.data.package.json).questions.length, 6);

    const j2 = await call(base, '/api/join', { method: 'POST', body: { name: 'Бета' } });
    const st2 = await call(base, '/api/team/state', { headers: { 'x-team-token': j2.data.token } });
    const t1 = JSON.parse(st1.data.package.json).questions.map((q) => q.text);
    const t2 = JSON.parse(st2.data.package.json).questions.map((q) => q.text);
    assert.equal(t1.some((x) => t2.includes(x)), false, 'пересечение выданных вопросов');

    // замену своего пакета HTTP тоже принимает
    const own = Array.from({ length: 6 }, (_, i) => ({
      text: `HTTP-свой вопрос ${i + 1}: что загадано в этой загадке про HTTP?`,
      answer: `HTTP-${i + 1}`,
    }));
    const p = await call(base, '/api/team/package', {
      method: 'POST',
      headers: { 'x-team-token': j1.data.token },
      body: { format: 'json', json: JSON.stringify({ team: 'Альфа', questions: own }) },
    });
    assert.equal(p.status, 200);
    const st1b = await call(base, '/api/team/state', { headers: { 'x-team-token': j1.data.token } });
    assert.equal(st1b.data.package.source, null);
    assert.deepEqual(JSON.parse(st1b.data.package.json).questions.map((q) => q.text), own.map((q) => q.text));
  } finally {
    app.dispose();
  }

  // без файла запаса: вход не выдаёт пакет (старое поведение)
  const app2 = createApp({ dbPath: ':memory:', adminToken: 'x', bankPath: null, stockFile: null, tickMs: 50 });
  await new Promise((resolve) => app2.server.listen(0, '127.0.0.1', resolve));
  const base2 = `http://127.0.0.1:${app2.server.address().port}`;
  try {
    const j = await call(base2, '/api/join', { method: 'POST', body: { name: 'Без запаса' } });
    assert.equal(j.status, 200);
    assert.equal(j.data.stockPackage, null);
    const st = await call(base2, '/api/team/state', { headers: { 'x-team-token': j.data.token } });
    assert.equal(st.data.package.submitted, false);
    const h = await call(base2, '/api/health');
    assert.equal(h.data.stock, null);
  } finally {
    app2.dispose();
  }

  // env: DIM_STOCK=0 выключает, DIM_STOCK_FILE задаёт свой путь
  assert.equal(stockFileFromEnv({ DIM_STOCK: '0' }), null);
  assert.equal(stockFileFromEnv({ DIM_STOCK: 'off' }), null);
  assert.equal(stockFileFromEnv({ DIM_STOCK_FILE: '/tmp/x.json' }), '/tmp/x.json');
  assert.equal(stockFileFromEnv({}), DEFAULT_STOCK_FILE);
});
