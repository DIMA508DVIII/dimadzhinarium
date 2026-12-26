#!/usr/bin/env node
// ===================================================================
//  server.mjs — HTTP-сервер «Димаджинариума» (без внешних зависимостей:
//  node:http + node:sqlite).
//
//  Страницы:
//    GET /            — страница команды (вход, пакет JSON/DOCX, ответы)
//    GET /admin       — админка ведущего (старт игры, фиксация вопросов)
//  API:
//    POST /api/join                     { name } → { team, token }
//    GET  /api/team/state               (X-Team-Token) — + game.phase/timeLeftMs/revealLeftMs
//    POST /api/team/package             (X-Team-Token) { format:'json', json } | { format:'docx', base64, filename }
//    POST /api/team/answer              (X-Team-Token) { answer } — только в фазе question до дедлайна
//    GET  /api/admin/state              (X-Admin-Token / ?token=) — canFinalize/canNext
//    POST /api/admin/start              (admin) { mode? } — когда все прислали пакеты
//    POST /api/admin/finalize           (admin) { overrides?: { teamId: bool } } → фаза reveal
//    POST /api/admin/next               (admin) — досрочно закончить показ ответа
//    POST /api/admin/settings           (admin) { scoringMode?, questionTimeMs?, revealMs? } — до старта
//    POST /api/admin/pause              (admin) — пауза текущего вопроса (таймер замирает)
//    POST /api/admin/resume             (admin) — снять паузу (отсчёт с остатка)
//    POST /api/admin/new-game           (admin) — финиш в архив + сброс лобби (или сброс лобби)
//    GET  /api/public/state             — для экрана зала: статус, таймеры, вопрос (ответ — в reveal), лидерборд
//    GET  /screen                       — страница для проектора (экран зала)
//    GET  /media/<file>                 — картинка-раздатка (из DOCX или JSON, data-URI)
//
//  POST /api/team/answer принимает { pass: true } — явный «ПАС» команды.
//
//  Таймеры: время вопроса истекло → автозакрытие; показ ответа кончился →
//  следующий вопрос (setTimeout-планировщик + ленивый processDue на каждом запросе).
//
//  Запуск: node src/server.mjs [dbPath] [port]
//  env: ADMIN_TOKEN (если не задан — генерируется и печатается), PORT, HOST, DIM_DB,
//       QUESTION_TIME_MS (60000), REVEAL_MS (8000), DIM_MEDIA_DIR, DIM_BANK_DB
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
  MEDIA_FILE_RE,
  mimeByMediaFile,
  DEFAULT_QUESTION_TIME_MS,
  DEFAULT_REVEAL_MS,
} from './game.mjs';
import { loadBank } from './bank_check.mjs';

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
 * Создать приложение: { server, db, adminToken, dispose }.
 * @param {{dbPath?:string, adminToken?:string|string[], serveStatic?:boolean,
 *          questionTimeMs?:number, revealMs?:number}} opts
 */
export function createApp({
  dbPath = ':memory:',
  adminToken = randomBytes(9).toString('hex'),
  serveStatic = true,
  questionTimeMs = Number(process.env.QUESTION_TIME_MS) || DEFAULT_QUESTION_TIME_MS,
  revealMs = Number(process.env.REVEAL_MS) || DEFAULT_REVEAL_MS,
  // каталог картинок-раздаток: DIM_MEDIA_DIR или <папка БД>/media (для ':memory:' — null)
  mediaDir = process.env.DIM_MEDIA_DIR || (dbPath === ':memory:' ? null : join(dirname(resolve(dbPath)), 'media')),
  // банк LQUIZ для проверки дублей и сложности: DIM_BANK_DB или ../improved/hermes_chgk.db
  // (если файла нет — дубли пропускаются, сложность считается эвристикой); null — не проверять
  bankPath = process.env.DIM_BANK_DB || join(__dirname, '..', '..', 'improved', 'hermes_chgk.db'),
} = {}) {
  const db = openDb(dbPath);
  ensureGame(db, { questionTimeMs, revealMs });
  const bank = bankPath
    ? loadBank(bankPath)
    : { available: false, path: null, count: 0, entries: [], byNorm: new Map() };
  const pages = {};
  if (serveStatic) {
    pages.client = readFileSync(join(__dirname, 'client.html'), 'utf8');
    pages.admin = readFileSync(join(__dirname, 'admin.html'), 'utf8');
    pages.screen = readFileSync(join(__dirname, 'screen.html'), 'utf8');
  }
  const adminTokens = new Set(Array.isArray(adminToken) ? adminToken : [adminToken]);

  // ---- таймеры: время вопроса истекло → автозакрытие; показ ответа кончился → следующий ----
  let timer = null;
  function schedule() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    let game;
    try {
      game = getGame(db);
    } catch {
      return;
    }
    if (game.status !== 'playing') return;
    let dueAt = null;
    if (game.phase === 'question' && game.deadline_at_ms != null) dueAt = game.deadline_at_ms;
    else if (game.phase === 'reveal' && game.phase_started_at_ms != null) {
      dueAt = game.phase_started_at_ms + game.reveal_ms;
    }
    if (dueAt == null) return;
    timer = setTimeout(
      () => {
        try {
          processDue(db);
        } catch (error) {
          console.error('timer error:', error);
        }
        schedule();
      },
      Math.max(0, dueAt - Date.now()) + 5
    );
    if (typeof timer.unref === 'function') timer.unref();
  }
  schedule();

  function requireAdmin(req, url) {
    const header = req.headers['x-admin-token'];
    const token = (typeof header === 'string' && header) || url.searchParams.get('token') || '';
    if (!adminTokens.has(token)) throw new GameError('нужен токен админа', { status: 401 });
  }

  function teamToken(req, url) {
    const header = req.headers['x-team-token'];
    return (typeof header === 'string' && header) || url.searchParams.get('token') || '';
  }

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
      // ленивое доведение игры по часам (если таймер ещё не сработал) + перепланирование после ответа
      try {
        processDue(db);
      } catch (error) {
        console.error('processDue:', error);
      }
      res.on('finish', schedule);

      if (method === 'GET' && (path === '/' || path === '/index.html')) {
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
        sendJson(res, 200, { ok: true, status: getGame(db).status });
        return;
      }

      // ---- команда ----
      if (method === 'POST' && path === '/api/join') {
        const body = await readJson(req);
        const { team, token } = joinTeam(db, body.name);
        sendJson(res, 200, {
          ok: true,
          team: { id: team.id, name: team.name, position: team.position },
          token,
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

      // ---- админ ----
      if (method === 'GET' && path === '/api/admin/state') {
        requireAdmin(req, url);
        sendJson(res, 200, { ok: true, ...adminState(db) });
        return;
      }
      if (method === 'POST' && path === '/api/admin/start') {
        requireAdmin(req, url);
        const body = await readJson(req);
        const game = startGame(db, { mode: body.mode });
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
        requireAdmin(req, url);
        const body = await readJson(req);
        const result = finalizeQuestion(db, { overrides: body.overrides });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }
      if (method === 'POST' && path === '/api/admin/next') {
        requireAdmin(req, url);
        const result = advanceAfterReveal(db, { force: true });
        sendJson(res, 200, { ok: true, advanced: result.advanced, finished: result.finished });
        return;
      }
      if (method === 'POST' && path === '/api/admin/settings') {
        requireAdmin(req, url);
        const body = await readJson(req);
        const game = updateSettings(db, {
          scoringMode: body.scoringMode ?? body.mode,
          questionTimeMs: body.questionTimeMs,
          revealMs: body.revealMs,
        });
        sendJson(res, 200, {
          ok: true,
          scoringMode: game.scoring_mode,
          questionTimeMs: game.question_time_ms,
          revealMs: game.reveal_ms,
        });
        return;
      }
      if (method === 'POST' && path === '/api/admin/pause') {
        requireAdmin(req, url);
        const result = pauseQuestion(db);
        sendJson(res, 200, { ok: true, remainingMs: result.remainingMs });
        return;
      }
      if (method === 'POST' && path === '/api/admin/resume') {
        requireAdmin(req, url);
        const result = resumeQuestion(db);
        sendJson(res, 200, { ok: true, remainingMs: result.remainingMs });
        return;
      }
      if (method === 'POST' && path === '/api/admin/new-game') {
        requireAdmin(req, url);
        const result = newGame(db);
        sendJson(res, 200, {
          ok: true,
          archived: result.archived ? { id: result.archived.id } : null,
          status: result.game.status,
        });
        return;
      }
      if (method === 'GET' && path === '/api/public/state') {
        sendJson(res, 200, { ok: true, ...publicState(db) });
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
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      server.close();
    } catch {
      /* уже закрыт */
    }
    try {
      db.close();
    } catch {
      /* уже закрыта */
    }
  }

  return { server, db, adminToken, mediaDir, bank, dispose };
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
  const { server, mediaDir, bank } = createApp({ dbPath, adminToken, questionTimeMs, revealMs, bankPath });
  server.listen(port, host, () => {
    console.log(`Димаджинариум: http://${host}:${port}/ — страница команды`);
    console.log(`              http://${host}:${port}/admin?token=${adminToken} — админка`);
    console.log(`              http://${host}:${port}/screen — экран зала (проектор)`);
    console.log(`ADMIN_TOKEN: ${adminToken}${envToken ? ' (из env)' : ' (сгенерирован)'}`);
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
  });
}
