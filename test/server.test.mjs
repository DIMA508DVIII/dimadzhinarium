import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/server.mjs';

// ---- минимальный ZIP/DOCX-писатель (как в improved/scripts/test_docx_parse.mjs) ----
function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const xmlEsc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function para(text) {
  const runs = [];
  String(text)
    .split('\n')
    .forEach((line, i) => {
      if (i > 0) runs.push('<w:br/>');
      runs.push(`<w:t xml:space="preserve">${xmlEsc(line)}</w:t>`);
    });
  return `<w:p><w:r>${runs.join('')}</w:r></w:p>`;
}

function buildDocx(questions) {
  const paragraphs = [];
  questions.forEach((q, i) => {
    paragraphs.push(para(`Вопрос ${i + 1}. ${q.text}`));
    paragraphs.push(para(`Ответ: ${q.answer}`));
    if (q.commentary) paragraphs.push(para(`Комментарий: ${q.commentary}`));
  });
  return buildZip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'word/document.xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body>${paragraphs.join('')}</w:body></w:document>`,
  });
}

function buildDocxWithImage(questions, png) {
  const paragraphs = [];
  questions.forEach((q, i) => {
    paragraphs.push(para(`Вопрос ${i + 1}. ${q.text}`));
    if (i === 0) {
      paragraphs.push(
        '<w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill>' +
          '<a:blip r:embed="rIdImg1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic>' +
          '</wp:inline></w:drawing></w:r></w:p>'
      );
    }
    paragraphs.push(para(`Ответ: ${q.answer}`));
  });
  return buildZip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'word/_rels/document.xml.rels':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>' +
      '</Relationships>',
    'word/document.xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body>${paragraphs.join('')}</w:body></w:document>`,
    'word/media/image1.png': png,
  });
}

function makeQuestions(teamName) {
  return Array.from({ length: 6 }, (_, i) => ({
    text: `Вопрос ${i + 1} команды «${teamName}»: что загадано в этой загадке?`,
    answer: `Ответ-${teamName}-${i + 1}`,
  }));
}

async function startTestApp(extra = {}) {
  // запас BINGO_TG в обычных HTTP-тестах выключен (вход не выдаёт пакет автоматически)
  const app = createApp({ dbPath: ':memory:', adminToken: 'test-admin-token', bankPath: null, stockFile: null, ...extra });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { ...app, base, close: () => app.dispose() };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(base, path, { method = 'GET', body, headers = {} } = {}) {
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
}

test('HTTP: лобби 3 команд (JSON + DOCX), старт админом, 18 вопросов, финиш', async () => {
  const app = await startTestApp();
  try {
    const admin = { 'x-admin-token': 'test-admin-token' };
    // без токена админа — 401
    assert.equal((await call(app.base, '/api/admin/state')).status, 401);

    // вход 3 команд
    const joined = [];
    for (const name of ['Альфа', 'Бета', 'Гамма']) {
      const r = await call(app.base, '/api/join', { method: 'POST', body: { name } });
      assert.equal(r.status, 200);
      assert.equal(r.data.ok, true);
      joined.push(r.data);
    }
    // дубль имени — 409
    assert.equal((await call(app.base, '/api/join', { method: 'POST', body: { name: 'альфа' } })).status, 409);

    // пакеты: Альфа — JSON, Бета — JSON, Гамма — DOCX
    const pkgA = { team: 'Альфа', questions: makeQuestions('Альфа') };
    let r = await call(app.base, '/api/team/package', {
      method: 'POST',
      headers: { 'x-team-token': joined[0].token },
      body: { format: 'json', json: JSON.stringify(pkgA) },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.questionsCount, 6);

    r = await call(app.base, '/api/team/package', {
      method: 'POST',
      headers: { 'x-team-token': joined[1].token },
      body: { format: 'json', json: JSON.stringify(makeQuestions('Бета')) },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));

    // DOCX для Гаммы: 6 вопросов, у первого — «Зачёт:»
    const gammaQuestions = makeQuestions('Гамма');
    gammaQuestions[0] = {
      text: 'Кто написал роман в стихах «Евгений Онегин»?',
      answer: 'Пушкин\n\nЗачёт: Александр Сергеевич Пушкин',
    };
    r = await call(app.base, '/api/team/package', {
      method: 'POST',
      headers: { 'x-team-token': joined[2].token },
      body: { format: 'docx', filename: 'gamma.docx', base64: buildDocx(gammaQuestions).toString('base64') },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.questionsCount, 6);
    assert.equal(r.data.format, 'docx');

    // плохой пакет не принимается
    r = await call(app.base, '/api/team/package', {
      method: 'POST',
      headers: { 'x-team-token': joined[0].token },
      body: { format: 'json', json: JSON.stringify({ questions: makeQuestions('Альфа').slice(0, 5) }) },
    });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /ровно 6 вопросов/);

    // админ видит: 3 команды, все прислали → canStart
    r = await call(app.base, '/api/admin/state', { headers: admin });
    assert.equal(r.data.canStart, true);
    assert.equal(r.data.teams.length, 3);
    assert.equal(r.data.game.status, 'questions');

    // старт игры
    r = await call(app.base, '/api/admin/start', { method: 'POST', headers: admin, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.game.status, 'playing');

    // после старта пакеты не принимаются, вход закрыт
    assert.equal(
      (await call(app.base, '/api/join', { method: 'POST', body: { name: 'Дельта' } })).status,
      409
    );

    // 18 вопросов (3 команды × 6): k-шаблон 0,1,2 по кругу
    const expected = Object.fromEntries(joined.map((j) => [j.team.id, 0]));
    let finishedSeen = false;
    for (let n = 0; n < 18; n += 1) {
      r = await call(app.base, '/api/admin/state', { headers: admin });
      assert.equal(r.data.game.status, 'playing');
      const q = r.data.question;
      assert.ok(q, `нет вопроса на шаге ${n}`);
      assert.equal(q.number, n + 1);
      const answering = joined.filter((j) => j.team.name !== q.authorName);
      const k = n % 3; // 0 → никому, 1 → 1/1, 2 → answering → никому
      for (let i = 0; i < answering.length; i += 1) {
        const text = i < k ? q.answer : 'Неверный ответ';
        // для вопроса Гаммы №1 проверяем зачёт по ФИО: вместо основного ответа шлём зачёт
        const answerText =
          q.authorName === 'Гамма' && q.round === 1 && i < k
            ? 'александр сергеевич пушкин'
            : text;
        const ans = await call(app.base, '/api/team/answer', {
          method: 'POST',
          headers: { 'x-team-token': answering[i].token },
          body: { answer: answerText },
        });
        assert.equal(ans.status, 200, JSON.stringify(ans.data));
      }
      // команда-автор не может отвечать на свой вопрос
      const authorJoin = joined.find((j) => j.team.name === q.authorName);
      const bad = await call(app.base, '/api/team/answer', {
        method: 'POST',
        headers: { 'x-team-token': authorJoin.token },
        body: { answer: 'что-то' },
      });
      assert.equal(bad.status, 409);

      const fin = await call(app.base, '/api/admin/finalize', { method: 'POST', headers: admin, body: {} });
      assert.equal(fin.status, 200, JSON.stringify(fin.data));
      assert.equal(fin.data.k, k);
      const playerPoints = k === 1 ? 1 : 0; // answering=2: 1 верный → игроку 1, автору 1
      const authorPoints = k === 1 ? 1 : 0;
      for (const a of fin.data.awards) {
        if (a.role === 'player') {
          assert.equal(a.points, playerPoints);
          expected[a.teamId] += a.points;
        } else {
          assert.equal(a.points, authorPoints);
          expected[a.teamId] += a.points;
        }
      }
      assert.equal(fin.data.phase, 'reveal');
      // в фазе показа ответа вопрос закрыт: ответы не принимаются
      const late = await call(app.base, '/api/team/answer', {
        method: 'POST',
        headers: { 'x-team-token': answering[0].token },
        body: { answer: 'поздно' },
      });
      assert.equal(late.status, 409);
      // следующий вопрос (или финал)
      const nxt = await call(app.base, '/api/admin/next', { method: 'POST', headers: admin, body: {} });
      assert.equal(nxt.status, 200, JSON.stringify(nxt.data));
      if (nxt.data.finished) finishedSeen = true;
    }
    assert.equal(finishedSeen, true);

    // финал: состояние админа и команды, лидерборд
    r = await call(app.base, '/api/admin/state', { headers: admin });
    assert.equal(r.data.game.status, 'finished');
    for (const row of r.data.leaderboard) {
      assert.equal(row.points, expected[row.teamId], `очки ${row.name}`);
    }
    const teamState = await call(app.base, '/api/team/state', {
      headers: { 'x-team-token': joined[0].token },
    });
    assert.equal(teamState.data.game.status, 'finished');

    // публичный лидерборд
    const pub = await call(app.base, '/api/public/state');
    assert.equal(pub.data.status, 'finished');
    assert.equal(pub.data.leaderboard.length, 3);

    // страницы отдаются
    const page = await fetch(app.base + '/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Димаджинариум/);
  } finally {
    app.close();
  }
});

test('HTTP: старт раньше времени и неверный токен команды', async () => {
  const app = await startTestApp();
  try {
    const admin = { 'x-admin-token': 'test-admin-token' };
    for (const name of ['Альфа', 'Бета']) {
      await call(app.base, '/api/join', { method: 'POST', body: { name } });
    }
    let r = await call(app.base, '/api/admin/state', { headers: admin });
    assert.equal(r.data.canStart, false);
    assert.match(r.data.startHint, /минимум 3/);
    r = await call(app.base, '/api/admin/start', { method: 'POST', headers: admin, body: {} });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /минимум 3/);

    // без токена команды / с чужим токеном — 401
    assert.equal((await call(app.base, '/api/team/state')).status, 401);
    assert.equal(
      (await call(app.base, '/api/team/state', { headers: { 'x-team-token': 'no-such-token' } })).status,
      401
    );
    // неверный токен админа
    assert.equal(
      (await call(app.base, '/api/admin/state', { headers: { 'x-admin-token': 'wrong' } })).status,
      401
    );
  } finally {
    app.close();
  }
});


test('HTTP: таймер как в LQUIZ — время вышло → автозакрытие, показ ответа → следующий вопрос', async () => {
  const app = await startTestApp({ questionTimeMs: 600, revealMs: 600 });
  try {
    const admin = { 'x-admin-token': 'test-admin-token' };
    const joined = [];
    for (const name of ['Альфа', 'Бета', 'Гамма']) {
      const r = await call(app.base, '/api/join', { method: 'POST', body: { name } });
      joined.push(r.data);
      await call(app.base, '/api/team/package', {
        method: 'POST',
        headers: { 'x-team-token': r.data.token },
        body: { format: 'json', json: JSON.stringify({ questions: makeQuestions(name) }) },
      });
    }
    let r = await call(app.base, '/api/admin/start', { method: 'POST', headers: admin, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.data));

    r = await call(app.base, '/api/admin/state', { headers: admin });
    assert.equal(r.data.game.phase, 'question');
    assert.equal(r.data.question.number, 1);
    assert.ok(r.data.game.timeLeftMs > 0 && r.data.game.timeLeftMs <= 600);

    // ответ до дедлайна принимается
    const answering = joined.filter((j) => j.team.name !== r.data.question.authorName);
    const ans = await call(app.base, '/api/team/answer', {
      method: 'POST',
      headers: { 'x-team-token': answering[0].token },
      body: { answer: 'Неверный ответ' },
    });
    assert.equal(ans.status, 200, JSON.stringify(ans.data));

    // ждём дедлайн → вопрос закрыт автоматически (k=0: ответ неверный), фаза показа ответа
    await sleep(800);
    r = await call(app.base, '/api/admin/state', { headers: admin });
    assert.equal(r.data.game.phase, 'reveal');
    assert.equal(r.data.question.number, 1);
    assert.equal(r.data.question.finalized, true);
    assert.equal(r.data.question.k, 0);
    assert.ok(r.data.game.revealLeftMs > 0);

    // команда видит правильный ответ в фазе показа
    const teamView = await call(app.base, '/api/team/state', {
      headers: { 'x-team-token': joined[0].token },
    });
    assert.equal(teamView.data.question.finalized, true);
    assert.ok(teamView.data.question.answer);

    // поздний ответ — отказ
    const late = await call(app.base, '/api/team/answer', {
      method: 'POST',
      headers: { 'x-team-token': answering[0].token },
      body: { answer: 'поздно' },
    });
    assert.equal(late.status, 409);
    assert.match(late.data.error, /время на ответ вышло/);

    // показ ответа закончился → вопрос 2
    await sleep(700);
    r = await call(app.base, '/api/admin/state', { headers: admin });
    assert.equal(r.data.game.phase, 'question');
    assert.equal(r.data.question.number, 2);
    assert.equal(r.data.question.round, 1);
    assert.equal(r.data.question.slot, 1);

    // настройки времени до старта недоступны после старта
    const bad = await call(app.base, '/api/admin/settings', {
      method: 'POST',
      headers: admin,
      body: { questionTimeMs: 30000 },
    });
    assert.equal(bad.status, 409);
  } finally {
    app.close();
  }
});


test('HTTP: пауза/продолжить, экран зала (/screen, public state), новая игра', async () => {
  const app = await startTestApp();
  try {
    const admin = { 'x-admin-token': 'test-admin-token' };
    // /screen отдаётся
    const screen = await fetch(app.base + '/screen');
    assert.equal(screen.status, 200);
    assert.match(await screen.text(), /экран зала/i);
    // public state в лобби
    let ps = await call(app.base, '/api/public/state');
    assert.equal(ps.status, 200);
    assert.equal(ps.data.ok, true);
    assert.equal(ps.data.status, 'questions');
    assert.equal(ps.data.question, null);
    // 3 команды + пакеты
    const joined = [];
    for (const name of ['Альфа', 'Бета', 'Гамма']) {
      const r = await call(app.base, '/api/join', { method: 'POST', body: { name } });
      joined.push(r.data);
    }
    for (const j of joined) {
      const r = await call(app.base, '/api/team/package', {
        method: 'POST',
        headers: { 'x-team-token': j.token },
        body: { format: 'json', json: JSON.stringify({ team: j.team.name, questions: makeQuestions(j.team.name) }) },
      });
      assert.equal(r.status, 200);
    }
    let r = await call(app.base, '/api/admin/start', { method: 'POST', headers: admin, body: {} });
    assert.equal(r.status, 200);
    // public state во время игры: вопрос есть, ответ скрыт
    ps = await call(app.base, '/api/public/state');
    assert.equal(ps.data.status, 'playing');
    assert.ok(ps.data.question.text);
    assert.equal(ps.data.question.answer, null);
    assert.equal(ps.data.game.paused, false);
    // пауза
    r = await call(app.base, '/api/admin/pause', { method: 'POST', headers: admin, body: {} });
    assert.equal(r.status, 200);
    assert.ok(r.data.remainingMs > 0);
    // ответ на паузе — 409
    r = await call(app.base, '/api/team/answer', {
      method: 'POST',
      headers: { 'x-team-token': joined[1].token },
      body: { answer: 'Не важно' },
    });
    assert.equal(r.status, 409);
    // admin state: canResume / canPause
    let st = await call(app.base, '/api/admin/state', { headers: admin });
    assert.equal(st.data.canResume, true);
    assert.equal(st.data.canPause, false);
    assert.equal(st.data.game.paused, true);
    // public state: пауза видна
    ps = await call(app.base, '/api/public/state');
    assert.equal(ps.data.game.paused, true);
    assert.ok(ps.data.game.timeLeftMs > 0);
    // продолжить
    r = await call(app.base, '/api/admin/resume', { method: 'POST', headers: admin, body: {} });
    assert.equal(r.status, 200);
    st = await call(app.base, '/api/admin/state', { headers: admin });
    assert.equal(st.data.game.paused, false);
    assert.equal(st.data.canPause, true);
    // ответ после продолжения принимается
    r = await call(app.base, '/api/team/answer', {
      method: 'POST',
      headers: { 'x-team-token': joined[1].token },
      body: { answer: 'Ответ-Альфа-1' },
    });
    assert.equal(r.status, 200);
    // доиграть 18 вопросов
    for (let i = 0; i < 18; i += 1) {
      const fin = await call(app.base, '/api/admin/finalize', { method: 'POST', headers: admin, body: {} });
      assert.equal(fin.status, 200);
      const nxt = await call(app.base, '/api/admin/next', { method: 'POST', headers: admin, body: {} });
      assert.equal(nxt.status, 200);
    }
    st = await call(app.base, '/api/admin/state', { headers: admin });
    assert.equal(st.data.game.status, 'finished');
    // новая игра: архив + сброс
    r = await call(app.base, '/api/admin/new-game', { method: 'POST', headers: admin, body: {} });
    assert.equal(r.status, 200);
    assert.ok(r.data.archived && r.data.archived.id >= 1);
    st = await call(app.base, '/api/admin/state', { headers: admin });
    assert.equal(st.data.game.status, 'questions');
    assert.equal(st.data.teams.length, 0);
    assert.equal(st.data.archive.length, 1);
    assert.equal(st.data.archive[0].teamCount, 3);
    ps = await call(app.base, '/api/public/state');
    assert.equal(ps.data.status, 'questions');
    assert.equal(ps.data.question, null);
  } finally {
    app.close();
  }
});

test('HTTP: медиа из DOCX/JSON, /media/<file> и ПАС', async () => {
  const mediaDir = mkdtempSync(join(tmpdir(), 'dim-http-media-'));
  const app = await startTestApp({ mediaDir });
  try {
    const admin = { 'x-admin-token': 'test-admin-token' };
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64'
    );
    const joined = [];
    for (const name of ['Альфа', 'Бета', 'Гамма']) {
      joined.push((await call(app.base, '/api/join', { method: 'POST', body: { name } })).data);
    }
    // Альфа — DOCX с картинкой в вопросе 1
    const docx = buildDocxWithImage(makeQuestions('Альфа'), png);
    let r = await call(app.base, '/api/team/package', {
      method: 'POST',
      headers: { 'x-team-token': joined[0].token },
      body: { format: 'docx', filename: 'a.docx', base64: docx.toString('base64') },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.mediaCount, 1);
    // Бета — JSON с data-URI картинкой в вопросе 3
    const qs = makeQuestions('Бета');
    qs[2] = { ...qs[2], image: `data:image/png;base64,${png.toString('base64')}` };
    r = await call(app.base, '/api/team/package', {
      method: 'POST',
      headers: { 'x-team-token': joined[1].token },
      body: { format: 'json', json: JSON.stringify({ questions: qs }) },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.mediaCount, 1);
    // Гамма — без картинок
    r = await call(app.base, '/api/team/package', {
      method: 'POST',
      headers: { 'x-team-token': joined[2].token },
      body: { format: 'json', json: JSON.stringify({ questions: makeQuestions('Гамма') }) },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.mediaCount, 0);

    r = await call(app.base, '/api/admin/start', { method: 'POST', headers: admin, body: {} });
    assert.equal(r.status, 200);

    // вопрос 1 — от Альфы (DOCX, картинка)
    let st = await call(app.base, '/api/admin/state', { headers: admin });
    const mediaUrl = st.data.question.mediaUrl;
    assert.match(mediaUrl, /^\/media\/q_[0-9a-f]{12}\.png$/);
    const img = await fetch(app.base + mediaUrl);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), png);

    // Бета нажимает ПАС, Гамма отвечает «Неверно»
    r = await call(app.base, '/api/team/answer', {
      method: 'POST',
      headers: { 'x-team-token': joined[1].token },
      body: { pass: true },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.pass, true);
    r = await call(app.base, '/api/team/answer', {
      method: 'POST',
      headers: { 'x-team-token': joined[2].token },
      body: { answer: 'Неверно' },
    });
    assert.equal(r.status, 200);

    st = await call(app.base, '/api/admin/state', { headers: admin });
    const row = st.data.question.submissions.find((s) => s.teamName === 'Бета');
    assert.equal(row.isPass, true);
    assert.equal(row.submitted, true);
    assert.equal(row.answer, null);
    assert.equal(row.autoCorrect, false);
    const ts = await call(app.base, '/api/team/state', { headers: { 'x-team-token': joined[1].token } });
    assert.equal(ts.data.question.myPass, true);

    const fin = await call(app.base, '/api/admin/finalize', { method: 'POST', headers: admin, body: {} });
    assert.equal(fin.data.k, 0);

    // обход каталога и несуществующий файл — 404
    assert.equal((await fetch(app.base + '/media/..%2f..%2fetc%2fpasswd')).status, 404);
    assert.equal((await fetch(app.base + '/media/q_000000000000.png')).status, 404);
  } finally {
    app.close();
    rmSync(mediaDir, { recursive: true, force: true });
  }
});

test('HTTP: валидатор — дубли против банка и сложность в админке/клиенте', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dim-srv-bank-'));
  const bankPath = join(dir, 'bank.db');
  const bdb = new DatabaseSync(bankPath);
  bdb.exec(
    `CREATE TABLE question_bank (question_key TEXT PRIMARY KEY, question_text TEXT, answer TEXT,
       package_id TEXT, accepted_answers TEXT, rejected_answers TEXT, needs_media INTEGER)`
  );
  bdb.prepare(
    `INSERT INTO question_bank (question_key, question_text, answer, package_id, accepted_answers,
       rejected_answers, needs_media) VALUES (?, ?, ?, ?, NULL, NULL, 0)`
  ).run(
    'K1',
    'Этот город стоит на реке Преголе и был основан в 1255 году. Назовите город.',
    'Калининград',
    'KRUG_SET'
  );
  bdb.close();
  const app = await startTestApp({ bankPath });
  try {
    const admin = { 'x-admin-token': 'test-admin-token' };
    const joined = [];
    for (const name of ['Альфа', 'Бета', 'Гамма']) {
      joined.push((await call(app.base, '/api/join', { method: 'POST', body: { name } })).data);
    }
    // Альфа: пакет с точным дублем вопроса банка
    const qs = makeQuestions('Альфа');
    qs[0] = {
      text: 'Этот город стоит на реке Преголе и был основан в 1255 году. Назовите город.',
      answer: 'Калининград',
    };
    let r = await call(app.base, '/api/team/package', {
      method: 'POST',
      headers: { 'x-team-token': joined[0].token },
      body: { format: 'json', json: JSON.stringify({ questions: qs }) },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.duplicates.length, 1);
    assert.ok(r.data.difficulty && r.data.difficulty.average >= 1);
    assert.ok(r.data.warnings.some((w) => /Q1: точный дубль вопроса из банка/.test(w)), r.data.warnings.join('; '));
    // остальные — обычные пакеты
    for (const j of [joined[1], joined[2]]) {
      r = await call(app.base, '/api/team/package', {
        method: 'POST',
        headers: { 'x-team-token': j.token },
        body: { format: 'json', json: JSON.stringify({ questions: makeQuestions(j.team.name) }) },
      });
      assert.equal(r.status, 200);
      assert.equal(r.data.duplicates.length, 0);
    }
    const st = await call(app.base, '/api/admin/state', { headers: admin });
    const alfa = st.data.teams.find((t) => t.name === 'Альфа');
    assert.equal(alfa.duplicates, 1);
    assert.ok(alfa.difficulty && alfa.difficulty.average > 0 && alfa.difficulty.label);
    assert.ok(alfa.warnings.some((w) => /точный дубль/.test(w)));
    const ts = await call(app.base, '/api/team/state', { headers: { 'x-team-token': joined[0].token } });
    assert.equal(ts.data.package.duplicates, 1);
    assert.ok(ts.data.package.difficulty.average > 0);
  } finally {
    app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeTestBank(path, count = 24) {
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
}

test('HTTP: комнаты — создание мастер-токеном, свой токен, изоляция', async () => {
  const app = await startTestApp();
  try {
    const master = { 'x-admin-token': 'test-admin-token' };
    // комнату создаёт только мастер-токен
    let r = await call(app.base, '/api/rooms', { method: 'POST', body: { title: 'Вечер 2' } });
    assert.equal(r.status, 401);
    r = await call(app.base, '/api/rooms', { method: 'POST', headers: master, body: { title: 'Вечер 2' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const code = r.data.room.id;
    const roomToken = r.data.room.adminToken;
    assert.match(code, /^[a-z0-9]{4}$/);
    assert.ok(roomToken && roomToken.length >= 8);
    assert.equal(r.data.links.client, `/r/${code}`);

    // страница команды по /r/<код>
    const page = await fetch(`${app.base}/r/${code}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Димаджинариум/);

    // вход в новую комнату с тем же именем, что и в main
    const j1 = await call(app.base, `/api/join?room=${code}`, { method: 'POST', body: { name: 'Альфа' } });
    assert.equal(j1.status, 200, JSON.stringify(j1.data));
    assert.equal(j1.data.room, code);
    const jMain = await call(app.base, '/api/join', { method: 'POST', body: { name: 'Альфа' } });
    assert.equal(jMain.status, 200);
    assert.notEqual(j1.data.token, jMain.data.token);

    // состояние комнаты: свой токен работает, мастер тоже, без токена 401
    assert.equal((await call(app.base, `/api/admin/state?room=${code}`)).status, 401);
    r = await call(app.base, `/api/admin/state?room=${code}`, { headers: { 'x-admin-token': roomToken } });
    assert.equal(r.status, 200);
    assert.equal(r.data.room.id, code);
    assert.equal(r.data.teams.length, 1);
    assert.ok(r.data.rooms.length >= 2);
    r = await call(app.base, `/api/admin/state?room=${code}`, { headers: master });
    assert.equal(r.status, 200);
    r = await call(app.base, '/api/admin/state', { headers: master });
    assert.equal(r.data.room.id, 'main');
    assert.equal(r.data.teams.length, 1);

    // несуществующая комната — 404
    assert.equal((await call(app.base, '/api/public/state?room=zzzz')).status, 404);
    assert.equal((await call(app.base, '/api/join?room=zzzz', { method: 'POST', body: { name: 'Х' } })).status, 404);

    // /api/rooms: мастер видит все, токен комнаты — только свою
    r = await call(app.base, '/api/rooms', { headers: master });
    assert.equal(r.data.master, true);
    assert.ok(r.data.rooms.some((x) => x.id === code) && r.data.rooms.some((x) => x.id === 'main'));
    r = await call(app.base, '/api/rooms', { headers: { 'x-admin-token': roomToken } });
    assert.equal(r.data.master, false);
    assert.deepEqual(
      r.data.rooms.map((x) => x.id),
      [code]
    );
    // токен комнаты не может создавать комнаты
    r = await call(app.base, '/api/rooms', { method: 'POST', headers: { 'x-admin-token': roomToken }, body: {} });
    assert.equal(r.status, 403);
  } finally {
    app.close();
  }
});

test('HTTP: ботовые команды в лобби (пакет из банка), удаление, старт', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dim-srv-bots-'));
  const bankPath = join(dir, 'bank.db');
  writeTestBank(bankPath, 24);
  const app = await startTestApp({ bankPath });
  try {
    const admin = { 'x-admin-token': 'test-admin-token' };
    const me = (await call(app.base, '/api/join', { method: 'POST', body: { name: 'Знатоки' } })).data;
    let r = await call(app.base, '/api/team/package', {
      method: 'POST',
      headers: { 'x-team-token': me.token },
      body: { format: 'json', json: JSON.stringify(makeQuestions('Знатоки')) },
    });
    assert.equal(r.status, 200);

    r = await call(app.base, '/api/admin/bots', { method: 'POST', headers: admin, body: { count: 2 } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(
      r.data.added.map((b) => b.name),
      ['Бот 1', 'Бот 2']
    );

    let st = await call(app.base, '/api/admin/state', { headers: admin });
    assert.equal(st.data.canStart, true);
    const bots = st.data.teams.filter((t) => t.isBot);
    assert.equal(bots.length, 2);
    assert.ok(bots.every((b) => b.submitted && b.questionsCount === 6));

    // удалить можно только последнего бота
    r = await call(app.base, '/api/admin/bots/remove', { method: 'POST', headers: admin, body: { teamId: bots[0].id } });
    assert.equal(r.status, 409);
    r = await call(app.base, '/api/admin/bots/remove', { method: 'POST', headers: admin, body: { teamId: bots[1].id } });
    assert.equal(r.status, 200);
    assert.equal(r.data.name, 'Бот 2');
    r = await call(app.base, '/api/admin/bots', { method: 'POST', headers: admin, body: { count: 1 } });
    assert.equal(r.data.added[0].name, 'Бот 2');

    r = await call(app.base, '/api/admin/start', { method: 'POST', headers: admin, body: {} });
    assert.equal(r.status, 200);
    st = await call(app.base, '/api/admin/state', { headers: admin });
    assert.equal(st.data.question.authorName, 'Знатоки');
    assert.ok(st.data.leaderboard.some((row) => row.isBot === true && row.name === 'Бот 1'));

    // после старта ботов добавлять/убирать нельзя
    r = await call(app.base, '/api/admin/bots', { method: 'POST', headers: admin, body: {} });
    assert.equal(r.status, 409);
    r = await call(app.base, '/api/admin/bots/remove', { method: 'POST', headers: admin, body: { teamId: bots[0].id } });
    assert.equal(r.status, 409);
  } finally {
    app.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // без банка — понятная ошибка 409
  const app2 = await startTestApp({ bankPath: null });
  try {
    const admin = { 'x-admin-token': 'test-admin-token' };
    await call(app2.base, '/api/join', { method: 'POST', body: { name: 'Альфа' } });
    const r = await call(app2.base, '/api/admin/bots', { method: 'POST', headers: admin, body: { count: 1 } });
    assert.equal(r.status, 409);
    assert.match(r.data.error, /банк LQUIZ не найден/);
  } finally {
    app2.close();
  }
});

function sseOpen(base, path, headers = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 8000);
  return fetch(base + path, { headers, signal: ac.signal }).then((res) => {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    return {
      status: res.status,
      contentType: res.headers.get('content-type'),
      async next(pred = () => true) {
        for (;;) {
          let idx;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const raw = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const line = raw.split('\n').find((l) => l.startsWith('data: '));
            if (!line) continue;
            const data = JSON.parse(line.slice(6));
            if (pred(data)) return data;
          }
          const { value, done } = await reader.read();
          if (done) return null;
          buf += decoder.decode(value, { stream: true });
        }
      },
      close() {
        clearTimeout(timer);
        try {
          ac.abort();
        } catch {
          /* уже закрыт */
        }
      },
    };
  });
}

test('HTTP: SSE — состояние экрана/команды/админа и пуш без опроса', async () => {
  const app = await startTestApp();
  let pub = null;
  let teamSse = null;
  let admSse = null;
  try {
    const admin = { 'x-admin-token': 'test-admin-token' };
    assert.equal((await fetch(`${app.base}/api/admin/events`)).status, 401);
    assert.equal((await fetch(`${app.base}/api/team/events?token=bad-token`)).status, 401);

    // публичный поток: первое событие — состояние main
    pub = await sseOpen(app.base, '/api/public/events');
    assert.equal(pub.status, 200);
    assert.match(pub.contentType, /text\/event-stream/);
    const first = await pub.next((d) => d && d.ok && d.room === 'main');
    assert.ok(first, 'первое SSE-событие public');
    assert.equal(first.teams.length, 0);

    // вход команды → пуш приходит без ручного опроса /api/public/state
    const joined = await call(app.base, '/api/join', { method: 'POST', body: { name: 'Пуш-команда' } });
    assert.equal(joined.status, 200);
    const pushed = await pub.next((d) => d && d.ok && d.teams && d.teams.some((t) => t.name === 'Пуш-команда'));
    assert.ok(pushed, 'SSE-пуш о входе команды');

    // поток команды: первое событие — состояние этой команды
    teamSse = await sseOpen(app.base, `/api/team/events?token=${joined.data.token}`);
    assert.equal(teamSse.status, 200);
    const teamState = await teamSse.next((d) => d && d.ok && d.team);
    assert.equal(teamState.team.name, 'Пуш-команда');

    // поток админа: состояние с комнатой и списком комнат
    admSse = await sseOpen(app.base, '/api/admin/events', { 'x-admin-token': 'test-admin-token' });
    assert.equal(admSse.status, 200);
    const adm = await admSse.next((d) => d && d.ok && d.room && Array.isArray(d.rooms));
    assert.equal(adm.room.id, 'main');
    assert.ok(adm.rooms.some((r) => r.id === 'main'));

    // SSE-пуш из админ-потока при изменении настроек (без опроса /api/admin/state)
    const set = await call(app.base, '/api/admin/settings', {
      method: 'POST',
      headers: admin,
      body: { questionTimeMs: 30000 },
    });
    assert.equal(set.status, 200);
    const changed = await admSse.next((d) => d && d.ok && d.game && d.game.questionTimeMs === 30000);
    assert.ok(changed, 'SSE-пуш админу об изменении настроек');
  } finally {
    pub?.close();
    teamSse?.close();
    admSse?.close();
    app.close();
  }
});
