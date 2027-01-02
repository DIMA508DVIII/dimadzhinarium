#!/usr/bin/env node
// ===================================================================
//  server.mjs — HTTP-сервер «Димаджинариума» (без внешних зависимостей:
//  node:http + node:sqlite). Несколько комнат (?room=<код>, по умолчанию main),
//  SSE-рассылка состояния, ботовые команды.
//
//  Страницы:
//    GET /                — страница команды (вход, пакет JSON/DOCX, ответы)
//    GET /r/<код>         — страница команды в комнате <код>
//    GET /admin?room=…    — админка ведущего (комнаты, старт, фиксация, боты)
//    GET /screen?room=…   — экран зала (проектор)
//    GET /view?room=…     — просмотр для зрителей: без поля ответа, выбор команды и имя
//                           (то же: /r/<код>/view)
//
//  API (у админских/public — ?room=<код>, по умолчанию main):
//    POST /api/join                     ?room= { name } → { team, token }
//    GET  /api/team/state               (X-Team-Token) — + game.phase/timeLeftMs/revealLeftMs
//    GET  /api/team/events              (X-Team-Token / ?token=) — SSE-поток состояния команды
//    POST /api/team/package             (X-Team-Token) { format:'json', json } | { format:'docx', base64, filename }
//    POST /api/team/answer              (X-Team-Token) { answer } | { pass: true } — в фазе question до дедлайна
//    GET  /api/public/state|events      ?room= — экран зала (SSE — поток состояния)
//    GET  /api/admin/state|events       (admin) ?room= — canFinalize/canNext, архив, комнаты
//    POST /api/admin/start              (admin) { mode? } — когда все прислали пакеты
//    POST /api/admin/finalize           (admin) { overrides?: { teamId: bool } } → фаза reveal
//    POST /api/admin/next               (admin) — досрочно закончить показ ответа
//    POST /api/admin/settings           (admin) { scoringMode?, questionTimeMs?, revealMs? } — до старта
//    POST /api/admin/pause|resume       (admin) — пауза текущего вопроса / продолжить с остатка
//    POST /api/admin/new-game           (admin) — финиш в архив + сброс лобби (или сброс лобби)
//    POST /api/admin/bots               (admin) { count? } — добавить ботовых команд (пакет из банка LQUIZ)
//    POST /api/admin/bots/remove        (admin) { teamId } — убрать последнего бота из лобби
//    GET  /api/rooms                    (admin) — список комнат (мастер-токен видит все)
//    POST /api/rooms                    (мастер-токен ADMIN_TOKEN) { title?, code? } → комната + её adminToken
//    GET  /media/<file>                 — картинка-раздатка (из DOCX или JSON, data-URI)
//
//  Токены: мастер-токен (ADMIN_TOKEN) подходит к любой комнате; у созданных
//  комнат свой admin_token (выдаётся при создании).
//
//  Таймеры и реалтайм: фоновая тикалка (tickMs=200 мс) доводит игры по часам
//  (processDue во всех играющих комнатах) и рассылает SSE-клиентам состояние
//  при изменениях (и раз в секунду — синхронизация таймера). Клиенты слушают
//  EventSource и опрашивают /state только как запасной вариант.
//
//  Запуск: node src/server.mjs [dbPath] [port]
//  env: ADMIN_TOKEN (если не задан — генерируется и печатается), PORT, HOST, DIM_DB,
//       QUESTION_TIME_MS (60000), REVEAL_MS (8000), DIM_MEDIA_DIR, DIM_BANK_DB,
//       DIM_STOCK_FILE (data/questions_BINGO_TG.json), DIM_STOCK=0 (не выдавать запас)
// ===================================================================
import { createServer as createHttpServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  openDb,
  ensureGame,
  GameError,
  getGame,
  joinTeam,
  submitPackage,
  startGame,
  updateSettings,
  submitAnswer,
  finalizeQuestion,
  advanceAfterReveal,
  processDue,
  teamState,
  adminState,
  publicState,
  pauseQuestion,
  resumeQuestion,
  newGame,
  addBotTeams,
  removeBotTeam,
  ensureRoom,
  roomExists,
  listRooms,
  createRoom,
  teamByToken,
  DEFAULT_ROOM,
  MEDIA_FILE_RE,
  mimeByMediaFile,
  DEFAULT_QUESTION_TIME_MS,
  DEFAULT_REVEAL_MS,
} from './game.mjs';
import { loadBank } from './bank_check.mjs';
import { dealStockPackage, importStock, stockFileFromEnv } from './stock.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 8 * 1024 * 1024; // 8 МБ (DOCX в base64)

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new GameError('слишком большой запрос (лимит 8 МБ)', { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new GameError('тело запроса — не JSON');
  }
}

/**
 * Создать приложение: { server, db, adminToken, mediaDir, bank, dispose }.
 * @param {{dbPath?:string, adminToken?:string|string[], serveStatic?:boolean,
 *          questionTimeMs?:number, revealMs?:number, mediaDir?:string|null,
 *          bankPath?:string|null, tickMs?:number}} opts
 */
export function createApp({
  dbPath = ':memory:',
  adminToken = randomBytes(9).toString('hex'),
  serveStatic = true,
  questionTimeMs = Number(process.env.QUESTION_TIME_MS) || DEFAULT_QUESTION_TIME_MS,
  revealMs = Number(process.env.REVEAL_MS) || DEFAULT_REVEAL_MS,
  // каталог картинок-раздаток: DIM_MEDIA_DIR или <папка БД>/media (для ':memory:' — null)
  mediaDir = process.env.DIM_MEDIA_DIR || (dbPath === ':memory:' ? null : join(dirname(resolve(dbPath)), 'media')),
  // банк LQUIZ для проверки дублей/сложности и пакетов ботов: DIM_BANK_DB или ../improved/hermes_chgk.db
  // (если файла нет — дубли пропускаются, сложность считается эвристикой); null — не проверять
  bankPath = process.env.DIM_BANK_DB || join(__dirname, '..', '..', 'improved', 'hermes_chgk.db'),
  tickMs = 200, // период доведения таймеров и SSE-рассылки
  // запас вопросов для новых команд (data/questions_BINGO_TG.json):
  // DIM_STOCK=0/off — выключить, DIM_STOCK_FILE — свой файл; null — не выдавать
  stockFile = stockFileFromEnv(),
} = {}) {
  const db = openDb(dbPath);
  ensureRoom(db, DEFAULT_ROOM, { questionTimeMs, revealMs });
  const bank = bankPath
    ? loadBank(bankPath)
    : { available: false, path: null, count: 0, entries: [], byNorm: new Map() };
  const stock = stockFile
    ? importStock(db, stockFile)
    : { available: false, file: null, package: null, imported: 0, skipped: 0 };
  const pages = {};
  if (serveStatic) {
    pages.client = readFileSync(join(__dirname, 'client.html'), 'utf8');
    pages.admin = readFileSync(join(__dirname, 'admin.html'), 'utf8');
    pages.screen = readFileSync(join(__dirname, 'screen.html'), 'utf8');
    pages.viewer = readFileSync(join(__dirname, 'viewer.html'), 'utf8');
  }
  const adminTokens = new Set(Array.isArray(adminToken) ? adminToken : [adminToken]);

  // ---- комнаты и авторизация ----
  function roomFromUrl(url) {
    const raw = String(url.searchParams.get('room') ?? '').trim().toLowerCase();
    const code = raw || DEFAULT_ROOM;
    const row = roomExists(db, code) ? db.prepare('SELECT * FROM rooms WHERE id = ?').get(code) : null;
    if (!row) throw new GameError(`комната «${code}» не найдена`, { status: 404 });
    return row;
  }

  function tokenOf(req, url, headerName) {
    const header = req.headers[headerName];
    return (typeof header === 'string' && header) || url.searchParams.get('token') || '';
  }

  function requireAdmin(req, url, roomRow) {
    const token = tokenOf(req, url, 'x-admin-token');
    if (adminTokens.has(token)) return { master: true, token };
    if (roomRow && roomRow.admin_token && token === roomRow.admin_token) {
      return { master: false, token };
    }
    throw new GameError('нужен токен админа', { status: 401 });
  }

  function requireMaster(req, url) {
    const token = tokenOf(req, url, 'x-admin-token');
    if (adminTokens.has(token)) return token;
    if (!token) throw new GameError('нужен токен админа', { status: 401 });
    if (db.prepare('SELECT id FROM rooms WHERE admin_token = ?').get(token)) {
      throw new GameError('нужен мастер-токен (ADMIN_TOKEN)', { status: 403 });
    }
    throw new GameError('неверный токен админа', { status: 401 });
  }

  function teamToken(req, url) {
    return tokenOf(req, url, 'x-team-token');
  }

  // ---- SSE: сервер сам присылает состояние (изменения + таймеры) ----
  const sseClients = new Set();
  let sseSeq = 0;
  const VOLATILE_KEYS = ['timeLeftMs', 'revealLeftMs', 'serverNowMs', 'deadlineAtMs'];

  function signatureOf(state) {
    if (!state || !state.game) return JSON.stringify(state);
    const game = { ...state.game };
    for (const k of VOLATILE_KEYS) delete game[k];
    return JSON.stringify({ ...state, game });
  }

  function stateForClient(c) {
    if (c.kind === 'public') return { ok: true, ...publicState(db, c.room) };
    if (c.kind === 'admin') return { ok: true, ...adminState(db, c.room) };
    return { ok: true, ...teamState(db, c.token) };
  }

  function pushClient(c, now) {
    let state;
    try {
      state = stateForClient(c);
    } catch (error) {
      if (error instanceof GameError && (error.status === 401 || error.status === 404)) {
        try {
          c.res.end();
        } catch {
          /* уже закрыт */
        }
        sseClients.delete(c);
        return;
      }
      throw error;
    }
    const sig = signatureOf(state);
    if (sig !== c.lastSig || now - c.lastSentAt >= 1000) {
      c.lastSig = sig;
      c.lastSentAt = now;
      try {
        c.res.write(`data: ${JSON.stringify(state)}\n\n`);
      } catch {
        sseClients.delete(c);
      }
    }
  }

  function openSse(req, res, client) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 1500\n\n');
    const c = { id: ++sseSeq, res, ...client, lastSig: null, lastSentAt: 0, lastPing: Date.now() };
    sseClients.add(c);
    req.on('close', () => {
      sseClients.delete(c);
      try {
        res.end();
      } catch {
        /* уже закрыт */
      }
    });
    try {
      pushClient(c, Date.now());
    } catch (error) {
      console.error('sse initial:', error);
    }
  }

  // ---- тик: доводим таймеры во всех играющих комнатах и рассылаем SSE ----
  function tick() {
    const now = Date.now();
    try {
      const rooms = new Set();
      for (const c of sseClients) if (c.room) rooms.add(c.room);
      for (const g of db.prepare("SELECT id FROM games WHERE status = 'playing'").all()) {
        rooms.add(g.id);
      }
      for (const room of rooms) processDue(db, now, room);
      for (const c of [...sseClients]) {
        if (now - c.lastPing >= 15000) {
          c.lastPing = now;
          try {
            c.res.write(': ping\n\n');
          } catch {
            sseClients.delete(c);
            continue;
          }
        }
        pushClient(c, now);
      }
    } catch (error) {
      console.error('tick:', error);
    }
  }
  const tickTimer = setInterval(tick, Math.max(50, Number(tickMs) || 200));
  if (typeof tickTimer.unref === 'function') tickTimer.unref();

  function sendPage(res, html) {
    if (!html) throw new GameError('страница недоступна', { status: 404 });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  }

  const server = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      const method = req.method || 'GET';

      // ---- страницы ----
      if (
        method === 'GET' &&
        (path === '/' || path === '/index.html' || /^\/r\/[a-z0-9][a-z0-9-]{1,23}\/?$/.test(path))
      ) {
        sendPage(res, pages.client);
        return;
      }
      if (method === 'GET' && (path === '/admin' || path === '/admin.html')) {
        sendPage(res, pages.admin);
        return;
      }
      if (method === 'GET' && (path === '/screen' || path === '/screen.html')) {
        sendPage(res, pages.screen);
        return;
      }
      if (
        method === 'GET' &&
        (path === '/view' ||
          path === '/view.html' ||
          /^\/r\/[a-z0-9][a-z0-9-]{1,23}\/view\/?$/.test(path))
      ) {
        sendPage(res, pages.viewer);
        return;
      }
      if (method === 'GET' && path.startsWith('/media/')) {
        const name = decodeURIComponent(path.slice('/media/'.length));
        if (!mediaDir || !MEDIA_FILE_RE.test(name) || name.includes('..')) {
          throw new GameError('медиафайл не найден', { status: 404 });
        }
        const mime = mimeByMediaFile(name);
        if (!mime) throw new GameError('медиафайл не найден', { status: 404 });
        let data;
        try {
          data = readFileSync(join(mediaDir, name));
        } catch {
          throw new GameError('медиафайл не найден', { status: 404 });
        }
        res.writeHead(200, {
          'content-type': mime,
          'content-length': data.length,
          'cache-control': 'public, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
        });
        res.end(data);
        return;
      }
      if (method === 'GET' && path === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === 'GET' && path === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          status: getGame(db, DEFAULT_ROOM).status,
          rooms: db.prepare('SELECT COUNT(*) AS c FROM rooms').get().c,
          sse: sseClients.size,
          stock: stock.available ? { package: stock.package, count: stock.imported } : null,
        });
        return;
      }

      // ---- команда ----
      if (method === 'POST' && path === '/api/join') {
        const room = roomFromUrl(url);
        const body = await readJson(req);
        const { team, token } = joinTeam(db, body.name, room.id);
        // Новой команде сразу выдаём пакет из запаса (BINGO_TG) — можно заменить своим.
        let stockPackage = null;
        if (stock.available) {
          try {
            const dealt = dealStockPackage(db, token, { mediaDir });
            if (dealt.dealt) stockPackage = { source: dealt.source, questionsCount: dealt.questionsCount };
          } catch {
            /* запас закончился/недоступен — команда пришлёт свой пакет */
          }
        }
        sendJson(res, 200, {
          ok: true,
          room: room.id,
          team: { id: team.id, name: team.name, position: team.position },
          token,
          stockPackage,
        });
        return;
      }
      if (method === 'GET' && path === '/api/team/state') {
        sendJson(res, 200, { ok: true, ...teamState(db, teamToken(req, url)) });
        return;
      }
      if (method === 'POST' && path === '/api/team/package') {
        const body = await readJson(req);
        const result = submitPackage(db, teamToken(req, url), body, { mediaDir, bank });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }
      if (method === 'POST' && path === '/api/team/answer') {
        const body = await readJson(req);
        const result = submitAnswer(db, teamToken(req, url), body.answer, { pass: body.pass === true });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      // ---- SSE-потоки (токен в query: EventSource не умеет заголовки) ----
      if (method === 'GET' && path === '/api/team/events') {
        const token = teamToken(req, url);
        const team = teamByToken(db, token);
        openSse(req, res, { kind: 'team', token, room: team.game_id || DEFAULT_ROOM });
        return;
      }
      if (method === 'GET' && path === '/api/public/events') {
        const room = roomFromUrl(url);
        openSse(req, res, { kind: 'public', room: room.id });
        return;
      }
      if (method === 'GET' && path === '/api/admin/events') {
        const room = roomFromUrl(url);
        requireAdmin(req, url, room);
        openSse(req, res, { kind: 'admin', room: room.id });
        return;
      }

      // ---- комнаты ----
      if (method === 'GET' && path === '/api/rooms') {
        const token = tokenOf(req, url, 'x-admin-token');
        const master = adminTokens.has(token);
        const own = master ? null : db.prepare('SELECT id FROM rooms WHERE admin_token = ?').get(token);
        if (!master && !own) throw new GameError('нужен токен админа', { status: 401 });
        const rooms = master ? listRooms(db) : listRooms(db).filter((r) => r.id === own.id);
        sendJson(res, 200, { ok: true, master, rooms });
        return;
      }
      if (method === 'POST' && path === '/api/rooms') {
        requireMaster(req, url);
        const body = await readJson(req);
        const { room, adminToken: roomToken } = createRoom(db, {
          code: body.code ?? null,
          title: body.title ?? null,
          adminToken: randomBytes(6).toString('hex'),
          questionTimeMs,
          revealMs,
        });
        sendJson(res, 200, {
          ok: true,
          room: { id: room.id, title: room.title, adminToken: roomToken },
          links: {
            client: `/r/${room.id}`,
            screen: `/screen?room=${room.id}`,
            viewer: `/view?room=${room.id}`,
            admin: `/admin?room=${room.id}&token=${roomToken}`,
          },
        });
        return;
      }

      // ---- админ комнаты (?room=<код>, по умолчанию main) ----
      if (method === 'GET' && path === '/api/admin/state') {
        const room = roomFromUrl(url);
        requireAdmin(req, url, room);
        sendJson(res, 200, { ok: true, ...adminState(db, room.id) });
        return;
      }
      if (method === 'POST' && path === '/api/admin/start') {
        const room = roomFromUrl(url);
        requireAdmin(req, url, room);
        const body = await readJson(req);
        const game = startGame(db, { mode: body.mode }, room.id);
        sendJson(res, 200, {
          ok: true,
          game: {
            status: game.status,
            teamCount: game.team_count,
            scoringMode: game.scoring_mode,
            currentRound: game.current_round,
            currentSlot: game.current_slot,
          },
        });
        return;
      }
      if (method === 'POST' && path === '/api/admin/finalize') {
        const room = roomFromUrl(url);
        requireAdmin(req, url, room);
        const body = await readJson(req);
        const result = finalizeQuestion(db, { overrides: body.overrides, room: room.id });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }
      if (method === 'POST' && path === '/api/admin/next') {
        const room = roomFromUrl(url);
        requireAdmin(req, url, room);
        const result = advanceAfterReveal(db, { force: true, room: room.id });
        sendJson(res, 200, { ok: true, advanced: result.advanced, finished: result.finished });
        return;
      }
      if (method === 'POST' && path === '/api/admin/settings') {
        const room = roomFromUrl(url);
        requireAdmin(req, url, room);
        const body = await readJson(req);
        const game = updateSettings(
          db,
          {
            scoringMode: body.scoringMode ?? body.mode,
            questionTimeMs: body.questionTimeMs,
            revealMs: body.revealMs,
          },
          room.id
        );
        sendJson(res, 200, {
          ok: true,
          scoringMode: game.scoring_mode,
          questionTimeMs: game.question_time_ms,
          revealMs: game.reveal_ms,
        });
        return;
      }
      if (method === 'POST' && path === '/api/admin/pause') {
        const room = roomFromUrl(url);
        requireAdmin(req, url, room);
        const result = pauseQuestion(db, { room: room.id });
        sendJson(res, 200, { ok: true, remainingMs: result.remainingMs });
        return;
      }
      if (method === 'POST' && path === '/api/admin/resume') {
        const room = roomFromUrl(url);
        requireAdmin(req, url, room);
        const result = resumeQuestion(db, { room: room.id });
        sendJson(res, 200, { ok: true, remainingMs: result.remainingMs });
        return;
      }
      if (method === 'POST' && path === '/api/admin/new-game') {
        const room = roomFromUrl(url);
        requireAdmin(req, url, room);
        const result = newGame(db, { room: room.id });
        sendJson(res, 200, {
          ok: true,
          archived: result.archived ? { id: result.archived.id } : null,
          status: result.game.status,
        });
        return;
      }
      if (method === 'POST' && path === '/api/admin/bots') {
        const room = roomFromUrl(url);
        requireAdmin(req, url, room);
        const body = await readJson(req);
        const result = addBotTeams(db, { count: body.count ?? 1, room: room.id, bank, mediaDir });
        sendJson(res, 200, { ok: true, added: result.added });
        return;
      }
      if (method === 'POST' && path === '/api/admin/bots/remove') {
        const room = roomFromUrl(url);
        requireAdmin(req, url, room);
        const body = await readJson(req);
        const result = removeBotTeam(db, body.teamId, room.id);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }
      if (method === 'GET' && path === '/api/public/state') {
        const room = roomFromUrl(url);
        sendJson(res, 200, { ok: true, ...publicState(db, room.id) });
        return;
      }

      throw new GameError('не найдено', { status: 404 });
    } catch (error) {
      if (error instanceof GameError) {
        sendJson(res, error.status ?? 400, {
          ok: false,
          error: error.message,
          details: error.details ?? undefined,
        });
        return;
      }
      console.error('server error:', error);
      sendJson(res, 500, { ok: false, error: 'внутренняя ошибка сервера' });
    }
  });

  function dispose() {
    clearInterval(tickTimer);
    for (const c of [...sseClients]) {
      try {
        c.res.end();
      } catch {
        /* уже закрыт */
      }
    }
    sseClients.clear();
    try {
      server.close();
    } catch {
      /* уже закрыт */
    }
    try {
      server.closeAllConnections?.();
    } catch {
      /* не поддерживается */
    }
    try {
      db.close();
    } catch {
      /* уже закрыта */
    }
  }

  return { server, db, adminToken, mediaDir, bank, stock, dispose };
}


if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dbPath = process.env.DIM_DB || process.argv[2] || join(process.cwd(), 'dimadzhinarium.db');
  const port = Number(process.env.PORT || process.argv[3] || 3010);
  const host = process.env.HOST || '127.0.0.1';
  const envToken = process.env.ADMIN_TOKEN;
  const adminToken = envToken || randomBytes(6).toString('hex');
  const questionTimeMs = Number(process.env.QUESTION_TIME_MS) || DEFAULT_QUESTION_TIME_MS;
  const revealMs = Number(process.env.REVEAL_MS) || DEFAULT_REVEAL_MS;
  const bankPath = process.env.DIM_BANK_DB || join(__dirname, '..', '..', 'improved', 'hermes_chgk.db');
  const stockFile = stockFileFromEnv();
  const { server, mediaDir, bank, stock } = createApp({
    dbPath,
    adminToken,
    questionTimeMs,
    revealMs,
    bankPath,
    stockFile,
  });
  server.listen(port, host, () => {
    console.log(`Димаджинариум: http://${host}:${port}/ — страница команды (комната по умолчанию main)`);
    console.log(`              http://${host}:${port}/r/<код> — команда в комнате <код>`);
    console.log(`              http://${host}:${port}/admin?token=${adminToken} — админка (комнаты, боты, комнаты выс.)`);
    console.log(`              http://${host}:${port}/screen — экран зала (проектор)`);
    console.log(`              http://${host}:${port}/view?room=<код> — просмотр для зрителей (без поля ответа)`);
    console.log(`ADMIN_TOKEN: ${adminToken}${envToken ? ' (из env)' : ' (сгенерирован)'} (мастер-токен: любая комната)`);
    console.log('SSE: /api/team/events, /api/admin/events, /api/public/events (рассылка каждые 200 мс при изменениях)');
    console.log(
      `Таймер: вопрос ${questionTimeMs / 1000} с, показ ответа ${revealMs / 1000} с ` +
        '(меняется в админке до старта или env QUESTION_TIME_MS/REVEAL_MS)'
    );
    console.log(`БД: ${dbPath}`);
    console.log(`Медиа: ${mediaDir || '— (картинки не сохраняются)'}`);
    console.log(
      bank.available
        ? `Банк LQUIZ: ${bank.count} вопросов (${bank.path}) — дубли проверяются`
        : `Банк LQUIZ не найден (${bankPath}) — дубли не проверяются`
    );
    console.log(
      stock.available
        ? `Запас вопросов: ${stock.package} — ${stock.imported} (пропущено: ${stock.skipped} не прошли проверку, ${stock.skippedMedia} с картинкой-раздаткой) (${stock.file}) — новым командам при входе выдаётся 6 вопросов`
        : `Запас вопросов не загружен (${stockFile || 'выключен DIM_STOCK'}) — команды присылают свои пакеты`
    );
  });
}
