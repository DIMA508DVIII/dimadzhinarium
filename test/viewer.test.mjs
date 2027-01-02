import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.mjs';

async function startTestApp(extra = {}) {
  const app = createApp({
    dbPath: ':memory:',
    adminToken: 'test-admin-token',
    bankPath: null,
    stockFile: null,
    ...extra,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { ...app, base, close: () => app.dispose() };
}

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

test('просмотр для зрителей: /view и /r/<код>/view отдают страницу без поля ответа', async () => {
  const app = await startTestApp();
  try {
    for (const path of ['/view?room=main', '/view.html', '/r/main/view', '/r/main/view/']) {
      const res = await fetch(app.base + path);
      assert.equal(res.status, 200, `${path} → ${res.status}`);
      assert.match(res.headers.get('content-type') || '', /text\/html/);
      const html = await res.text();
      // выбор команды из подключившихся + поле имени
      assert.ok(html.includes('id="join-card"'), `${path}: нет блока выбора`);
      assert.ok(html.includes('id="team-select"'), `${path}: нет списка команд`);
      assert.ok(html.includes('id="viewer-name"'), `${path}: нет поля имени`);
      assert.ok(html.includes('id="join-btn"'), `${path}: нет кнопки «Смотреть»`);
      // поля ответа и отправки ответа в просмотре нет
      assert.ok(!html.includes('answer-text'), `${path}: в просмотре не должно быть поля ответа`);
      assert.ok(!html.includes('/api/team/answer'), `${path}: просмотр не должен отправлять ответ`);
      assert.ok(!html.includes('pass-btn'), `${path}: в просмотре нет кнопки ПАС`);
    }
  } finally {
    app.close();
  }
});

test('просмотр: список команд берётся из publicState (кто уже подключился)', async () => {
  const app = await startTestApp();
  try {
    const empty = await call(app.base, '/api/public/state?room=main');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data.teams, []);

    const join = await call(app.base, '/api/join?room=main', { method: 'POST', body: { name: 'Коты' } });
    assert.equal(join.status, 200);
    assert.ok(join.data.token, 'команда получает токен');

    const st = await call(app.base, '/api/public/state?room=main');
    assert.equal(st.status, 200);
    assert.deepEqual(
      st.data.teams.map((t) => t.name),
      ['Коты'],
      'подключившаяся команда видна зрителю'
    );

    // без токена команды ответ отправить нельзя — просмотр не может отвечать
    const answer = await call(app.base, '/api/team/answer', { method: 'POST', body: { answer: 'Ответ' } });
    assert.equal(answer.status, 401);
  } finally {
    app.close();
  }
});

test('просмотр: ссылка в /api/rooms и в админке, комната по коду', async () => {
  const app = await startTestApp();
  try {
    const master = { 'x-admin-token': 'test-admin-token' };
    const created = await call(app.base, '/api/rooms', {
      method: 'POST',
      headers: master,
      body: { code: 'vroom', title: 'Комната зрителя' },
    });
    assert.equal(created.status, 200);
    assert.equal(created.data.links.viewer, '/view?room=vroom');
    assert.equal(created.data.links.client, '/r/vroom');
    assert.equal(created.data.links.screen, '/screen?room=vroom');

    const page = await fetch(`${app.base}/r/vroom/view`);
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes('id="team-select"'));

    const admin = await (await fetch(`${app.base}/admin?room=vroom`)).text();
    assert.ok(admin.includes('/view?room='), 'в админке есть ссылка на просмотр');
  } finally {
    app.close();
  }
});

test('просмотр: без статики страница недоступна (404)', async () => {
  const app = await startTestApp({ serveStatic: false });
  try {
    const res = await call(app.base, '/view?room=main');
    assert.equal(res.status, 404);
  } finally {
    app.close();
  }
});
