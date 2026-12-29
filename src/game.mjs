// ===================================================================
//  game.mjs — бизнес-логика «Димаджинариума» без HTTP:
//    лобби: команды входят (имя → токен), присылают пакет из 6 вопросов
//      (JSON вставкой или DOCX-файлом), пакет валидируется и кладётся
//      в questions (round_no = 1..6, slot_no = позиция команды);
//    старт: админ запускает игру, когда пакеты прислали 3…7 команд;
//    игра: раунд r, слот s → вопрос №r команды с позицией s; отвечают
//      N−1 команд; у вопроса дедлайн (question_time_ms) — время вышло →
//      автозакрытие (finalizeQuestion), затем фаза показа ответа (reveal_ms);
//      ведущий может закрыть вопрос досрочно (finalizeQuestion) и пропустить
//      показ (advanceAfterReveal force) — processDue() доводит игру по часам;
//      очки — score_events по awardQuestion (normal/hardcore);
//      после 6·N вопросов — finished;
//    пауза: ведущий может поставить вопрос на паузу (pauseQuestion) — дедлайн
//      снимается, остаток сохраняется в pause_remaining_ms, ответы не
//      принимаются; resumeQuestion продолжает с остатка;
//    новая игра: newGame() — финишировавшую партию кладёт в games_archive
//      и сбрасывает лобби (status='questions'); лобби без партии — чистит.
// ===================================================================
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocx } from './docx_parse.mjs';
import { acceptedOf, validatePackage, validateQuestion } from './validate_questions.mjs';
import { normKey } from './bank_check.mjs';
import { isAcceptedAnswer, mainAnswerFrom } from './answer_clean.mjs';
import {
  awardQuestion,
  answeringFor,
  MODES,
  DEFAULT_MODE,
  TEAMS_MIN,
  TEAMS_MAX,
} from './scoring.mjs';
import { openDb } from './db.mjs';

export { openDb };
export const GAME_ID = 'main';
export const DEFAULT_ROOM = GAME_ID;
export const ROOM_CODE_RE = /^[a-z0-9][a-z0-9-]{1,23}$/;
const RESERVED_ROOM_CODES = new Set(['admin', 'api', 'media', 'r', 'screen', 'favicon.ico']);
export const ROUNDS = 6;
export const QUESTIONS_PER_TEAM = ROUNDS;
export const DEFAULT_QUESTION_TIME_MS = 60000; // время на ответ (как ROUND_TIME_MS в LQUIZ, но запас на ввод текста)
export const DEFAULT_REVEAL_MS = 8000; // показ правильного ответа перед следующим вопросом
export const MEDIA_MAX_BYTES = 5 * 1024 * 1024; // лимит одной картинки-раздатки
export const MEDIA_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/; // имя файла в media-каталоге
const IMAGE_EXT_BY_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/tiff': 'tif',
};
const MEDIA_MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
};

/** MIME по расширению файла media-каталога (или null). */
export function mimeByMediaFile(name) {
  const ext = String(name ?? '').split('.').pop().toLowerCase();
  return MEDIA_MIME_BY_EXT[ext] ?? null;
}

/** Сохранить картинку-раздатку в media-каталог (имя по sha1); вернуть {fileName, mime} или null. */
function saveMediaFile(data, mime, mediaDir, warnings, qNum) {
  const mimeNorm = String(mime ?? '').toLowerCase();
  const ext = IMAGE_EXT_BY_MIME[mimeNorm];
  if (!Buffer.isBuffer(data) || data.length === 0) {
    warnings.push(`вопрос ${qNum}: пустая картинка — пропущена`);
    return null;
  }
  if (!ext) {
    warnings.push(
      `вопрос ${qNum}: формат картинки ${mimeNorm || '—'} не поддерживается (png, jpeg, gif, webp, bmp, tiff)`
    );
    return null;
  }
  if (data.length > MEDIA_MAX_BYTES) {
    warnings.push(
      `вопрос ${qNum}: картинка ${(data.length / 1048576).toFixed(1)} МБ больше лимита ${MEDIA_MAX_BYTES / 1048576} МБ — пропущена`
    );
    return null;
  }
  if (!mediaDir) {
    warnings.push(`вопрос ${qNum}: картинка не сохранена — каталог media не задан (DIM_MEDIA_DIR)`);
    return null;
  }
  const hash = createHash('sha1').update(data).digest('hex').slice(0, 12);
  const fileName = `q_${hash}.${ext}`;
  try {
    mkdirSync(mediaDir, { recursive: true });
    const target = join(mediaDir, fileName);
    if (!existsSync(target)) writeFileSync(target, data);
  } catch (error) {
    warnings.push(`вопрос ${qNum}: не удалось сохранить картинку: ${error.message}`);
    return null;
  }
  return { fileName, mime: mimeNorm };
}

export class GameError extends Error {
  constructor(message, { status = 400, details = null } = {}) {
    super(message);
    this.name = 'GameError';
    this.status = status;
    this.details = details;
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Код комнаты (slug) с проверкой; по умолчанию 'main'. */
export function normRoom(room) {
  const code = String(room ?? DEFAULT_ROOM).trim().toLowerCase() || DEFAULT_ROOM;
  if (!ROOM_CODE_RE.test(code) || RESERVED_ROOM_CODES.has(code)) {
    throw new GameError(`некорректный код комнаты: «${code}»`);
  }
  return code;
}

/** Создать игру комнаты (статус 'questions' — сбор пакетов), если её нет. */
export function ensureGame(db, { questionTimeMs, revealMs, room = DEFAULT_ROOM } = {}) {
  const id = normRoom(room);
  let game = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
  if (!game) {
    db.prepare(
      `INSERT INTO games (id, status, team_count, scoring_mode, question_time_ms, reveal_ms)
       VALUES (?, 'questions', 6, ?, ?, ?)`
    ).run(
      id,
      DEFAULT_MODE,
      questionTimeMs ?? DEFAULT_QUESTION_TIME_MS,
      revealMs ?? DEFAULT_REVEAL_MS
    );
    game = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
  }
  return game;
}

export function getGame(db, room = DEFAULT_ROOM) {
  const id = normRoom(room);
  return db.prepare('SELECT * FROM games WHERE id = ?').get(id) ?? ensureGame(db, { room: id });
}

/** Есть ли комната в БД. */
export function roomExists(db, room) {
  const id = String(room ?? '').trim().toLowerCase();
  return Boolean(id && db.prepare('SELECT id FROM rooms WHERE id = ?').get(id));
}

/** Создать комнату (или убедиться, что есть): строка rooms + игра. */
export function ensureRoom(db, room = DEFAULT_ROOM, { questionTimeMs, revealMs, title = null } = {}) {
  const id = normRoom(room);
  if (!db.prepare('SELECT id FROM rooms WHERE id = ?').get(id)) {
    db.prepare('INSERT INTO rooms (id, title) VALUES (?, ?)').run(id, title);
  }
  ensureGame(db, { questionTimeMs, revealMs, room: id });
  return db.prepare('SELECT * FROM rooms WHERE id = ?').get(id);
}

function genRoomCode(db) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  for (let attempt = 0; attempt < 50; attempt += 1) {
    let code = '';
    for (let i = 0; i < 4; i += 1) code += alphabet[randomBytes(1)[0] % alphabet.length];
    if (!db.prepare('SELECT id FROM rooms WHERE id = ?').get(code)) return code;
  }
  throw new GameError('не удалось подобрать код комнаты', { status: 500 });
}

/** Новая комната: код (или случайный 4-символьный), название, свой токен админа. */
export function createRoom(
  db,
  { code = null, title = null, adminToken = randomBytes(6).toString('hex'), questionTimeMs, revealMs } = {}
) {
  const id = code ? normRoom(code) : genRoomCode(db);
  if (db.prepare('SELECT id FROM rooms WHERE id = ?').get(id)) {
    throw new GameError(`комната «${id}» уже есть`, { status: 409 });
  }
  const cleanTitle = title != null && String(title).trim() ? String(title).trim().slice(0, 80) : null;
  db.prepare('INSERT INTO rooms (id, title, admin_token) VALUES (?, ?, ?)').run(
    id,
    cleanTitle,
    adminToken
  );
  ensureGame(db, { questionTimeMs, revealMs, room: id });
  return { room: db.prepare('SELECT * FROM rooms WHERE id = ?').get(id), adminToken };
}

/** Все комнаты со статусом игры и числом команд. */
export function listRooms(db) {
  return db
    .prepare(
      `SELECT r.id, r.title, r.created_at AS createdAt, g.status AS status,
              (SELECT COUNT(*) FROM teams t WHERE t.game_id = r.id) AS teams
         FROM rooms r JOIN games g ON g.id = r.id
        ORDER BY r.created_at, r.id`
    )
    .all();
}

/** Команды комнаты с пакетами: количество вопросов, формат, мета. */
export function listTeams(db, room = DEFAULT_ROOM) {
  const code = normRoom(room);
  return db
    .prepare(
      `SELECT t.*, p.format AS format, p.meta AS meta, p.payload AS payload,
              p.submitted_at AS package_submitted_at,
              (SELECT COUNT(*) FROM questions q
                WHERE q.game_id = ? AND q.author_team_id = t.id) AS questions_count
         FROM teams t
         LEFT JOIN packages p ON p.team_id = t.id
        WHERE t.game_id = ?
        ORDER BY t.position, t.id`
    )
    .all(code, code);
}

export function teamByToken(db, token) {
  const team = token
    ? db.prepare('SELECT * FROM teams WHERE token = ?').get(String(token))
    : null;
  if (!team) throw new GameError('неизвестный токен команды', { status: 401 });
  return team;
}

/** Вход команды в лобби: имя → команда + токен. Позиция = порядок входа (0..N−1). */
export function joinTeam(db, rawName, room = DEFAULT_ROOM) {
  const code = normRoom(room);
  ensureGame(db, { room: code });
  const game = getGame(db, code);
  const name = String(rawName ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (name.length < 2 || name.length > 40) throw new GameError('имя команды: от 2 до 40 символов');
  if (game.status !== 'questions') {
    throw new GameError('регистрация закрыта: игра уже идёт или завершена', { status: 409 });
  }
  // SQLite COLLATE NOCASE не сворачивает кириллицу — сравниваем в JS
  const existingNames = db.prepare('SELECT name FROM teams WHERE game_id = ?').all(code);
  if (existingNames.some((t) => t.name.toLowerCase() === name.toLowerCase())) {
    throw new GameError(`команда «${name}» уже есть`, { status: 409 });
  }
  const count = db.prepare('SELECT COUNT(*) AS c FROM teams WHERE game_id = ?').get(code).c;
  if (count >= TEAMS_MAX) throw new GameError(`максимум ${TEAMS_MAX} команд`, { status: 409 });
  const token = randomBytes(12).toString('hex');
  const res = db
    .prepare('INSERT INTO teams (game_id, name, token, position) VALUES (?, ?, ?, ?)')
    .run(code, name, token, count);
  const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(Number(res.lastInsertRowid));
  return { team, token };
}

/** Привести вопрос к хранимому виду: основной ответ + зачёт (из answer и accepted_answers). */
export function normalizeQuestion(q) {
  const rawAnswer = String(q?.answer ?? '').trim();
  const accepted = acceptedOf(q);
  const main = mainAnswerFrom(rawAnswer) || rawAnswer;
  return {
    text: String(q?.text ?? '').trim(),
    answer: main,
    accepted_answers: accepted.length ? accepted.join('; ') : null,
    rejected_answers: q?.rejected_answers != null ? String(q.rejected_answers).trim() || null : null,
    commentary: q?.commentary != null ? String(q.commentary).trim() || null : null,
    media_file: q?.media_file ?? null,
    media_mime: q?.media_mime ?? null,
    media_kind: q?.media_kind ?? null,
  };
}

function parseJsonPackage(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new GameError(`JSON не разобран: ${error.message}`);
  }
  let questions = null;
  let teamField = null;
  if (Array.isArray(data)) {
    if (data.length > 0 && data[0] && typeof data[0] === 'object' && Array.isArray(data[0].questions)) {
      if (data.length > 1) throw new GameError('в файле несколько пакетов — пришлите один');
      questions = data[0].questions;
      teamField = data[0].team ?? null;
    } else {
      questions = data;
    }
  } else if (data && typeof data === 'object' && Array.isArray(data.questions)) {
    questions = data.questions;
    teamField = data.team ?? null;
  }
  if (!Array.isArray(questions)) {
    throw new GameError('ожидается { team, questions: [...] } или массив вопросов');
  }
  return { questions, teamField };
}

function parseDocxPackage(base64) {
  const buf = Buffer.from(String(base64 ?? ''), 'base64');
  if (buf.length < 4) throw new GameError('пустой или битый DOCX (нет данных)');
  let parsed;
  try {
    parsed = parseDocx(buf, { embedImages: false });
  } catch (error) {
    throw new GameError(`DOCX не разобран: ${error.message}`);
  }
  const warnings = [...(parsed.warnings ?? [])];
  const mediaByPath = new Map((parsed.media ?? []).map((m) => [m.path, m]));
  const questions = (parsed.questions ?? []).map((q, idx) => {
    const entry = q.image ? mediaByPath.get(q.image) : null;
    if (Number(q.needs_media) === 1 && !entry) {
      warnings.push(`вопрос ${idx + 1}: картинка-раздатка не найдена в DOCX — вопрос будет без картинки`);
    }
    return {
      text: q.text,
      answer: q.answer,
      commentary: q.commentary || null,
      mediaKind: entry ? q.media_kind ?? 'graphics' : null,
      mediaData: entry?.data ?? null,
      mediaMime: entry?.mime ?? null,
    };
  });
  return { questions, warnings };
}

/** Картинка из JSON-вопроса: data-URI (поле image / image_base64) или base64 + image_mime. */
function jsonImageOf(q, warnings, idx) {
  const raw = q?.image_base64 ?? q?.imageBase64 ?? q?.image ?? null;
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string') {
    warnings.push(`вопрос ${idx + 1}: поле image должно быть строкой (data-URI base64)`);
    return null;
  }
  const s = raw.trim();
  const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(s);
  if (m) return { data: Buffer.from(m[2], 'base64'), mime: m[1].toLowerCase() };
  const mime = q?.image_mime ?? q?.imageMime ?? null;
  if (mime) return { data: Buffer.from(s, 'base64'), mime: String(mime).toLowerCase() };
  warnings.push(
    `вопрос ${idx + 1}: поле image не распознано — нужен data-URI data:image/...;base64,... (или image_base64 + image_mime)`
  );
  return null;
}

function preparePackage(team, input, { mediaDir = null, bank = null, source = null } = {}) {
  const format = String(input?.format ?? '').toLowerCase();
  let questions;
  let warnings = [];
  let payload = null;
  let teamField = null;
  let filename = null;
  if (format === 'json') {
    const text = typeof input.json === 'string' ? input.json : '';
    if (!text.trim()) throw new GameError('пустой JSON');
    ({ questions, teamField } = parseJsonPackage(text));
    const imgWarnings = [];
    questions = questions.map((q, idx) => {
      const img = jsonImageOf(q, imgWarnings, idx);
      return { ...q, mediaData: img?.data ?? null, mediaMime: img?.mime ?? null, mediaKind: img ? 'graphics' : null };
    });
    warnings.push(...imgWarnings);
    payload = text;
  } else if (format === 'docx') {
    filename = input.filename ? String(input.filename).slice(0, 120) : 'package.docx';
    const parsed = parseDocxPackage(input.base64 ?? input.docxBase64 ?? '');
    questions = parsed.questions;
    warnings = parsed.warnings;
    payload = filename;
  } else {
    throw new GameError("format должен быть 'json' или 'docx'");
  }
  if (!Array.isArray(questions)) throw new GameError('в пакете нет вопросов');
  if (questions.length !== QUESTIONS_PER_TEAM) {
    throw new GameError(
      `нужно ровно ${QUESTIONS_PER_TEAM} вопросов, получено ${questions.length}`
    );
  }
  const { errors, warnings: validatorWarnings, difficulty, duplicates } = validatePackage(
    { team: team.name, questions },
    { bank }
  );
  warnings.push(...validatorWarnings);
  if (errors.length) {
    throw new GameError('пакет не прошёл проверку', { details: { errors, warnings } });
  }
  if (teamField && String(teamField).trim().toLowerCase() !== team.name.toLowerCase()) {
    warnings.push(`в пакете указана команда «${teamField}» — сохраняем за «${team.name}»`);
  }
  const normalized = questions.map((q, idx) => {
    const norm = normalizeQuestion(q);
    if (q.mediaData) {
      const saved = saveMediaFile(q.mediaData, q.mediaMime, mediaDir, warnings, idx + 1);
      if (saved) {
        norm.media_file = saved.fileName;
        norm.media_mime = saved.mime;
        norm.media_kind = q.mediaKind || 'graphics';
      }
    }
    return norm;
  });
  return {
    format,
    questions: normalized,
    warnings,
    payload,
    filename,
    difficulty,
    duplicates,
    source: source ? String(source) : null,
  };
}

/** Принять пакет вопросов от команды (до старта игры). Повторная отправка заменяет пакет. */
export function submitPackage(db, token, input, opts = {}) {
  const team = teamByToken(db, token);
  const room = team.game_id || DEFAULT_ROOM;
  const game = getGame(db, room);
  if (game.status !== 'questions') {
    throw new GameError('приём пакетов закрыт: игра уже идёт или завершена', { status: 409 });
  }
  const prep = preparePackage(team, input, opts);
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM questions WHERE game_id = ? AND author_team_id = ?').run(
      room,
      team.id
    );
    const ins = db.prepare(
      `INSERT INTO questions (game_id, author_team_id, round_no, slot_no, text, answer,
         accepted_answers, rejected_answers, commentary, media_file, media_mime, media_kind, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved')`
    );
    prep.questions.forEach((q, i) => {
      ins.run(
        room,
        team.id,
        i + 1,
        team.position,
        q.text,
        q.answer,
        q.accepted_answers,
        q.rejected_answers,
        q.commentary,
        q.media_file,
        q.media_mime,
        q.media_kind
      );
    });
    const meta = JSON.stringify({
      warnings: prep.warnings,
      questionsCount: prep.questions.length,
      filename: prep.filename,
      difficulty: prep.difficulty
        ? { average: prep.difficulty.average, label: prep.difficulty.label }
        : null,
      duplicates: prep.duplicates ? prep.duplicates.length : 0,
      source: prep.source ?? null, // 'stock:BINGO_TG' — пакет выдан из запаса
    });
    db.prepare(
      `INSERT INTO packages (team_id, format, payload, meta, submitted_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(team_id) DO UPDATE SET
         format = excluded.format, payload = excluded.payload, meta = excluded.meta,
         submitted_at = CURRENT_TIMESTAMP`
    ).run(team.id, prep.format, prep.payload, meta);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return {
    questionsCount: prep.questions.length,
    warnings: prep.warnings,
    format: prep.format,
    mediaCount: prep.questions.filter((q) => q.media_file).length,
    difficulty: prep.difficulty
      ? { average: prep.difficulty.average, label: prep.difficulty.label }
      : null,
    duplicates: prep.duplicates ?? [],
  };
}

/** Настройки игры до старта: режим начисления, время на вопрос и показ ответа (мс). */
export function updateSettings(db, { scoringMode, questionTimeMs, revealMs } = {}, room = DEFAULT_ROOM) {
  const code = normRoom(room);
  const game = getGame(db, code);
  if (game.status !== 'questions') {
    throw new GameError('настройки можно менять только до старта игры', { status: 409 });
  }
  const next = {
    scoring_mode: game.scoring_mode,
    question_time_ms: game.question_time_ms,
    reveal_ms: game.reveal_ms,
  };
  if (scoringMode !== undefined) {
    if (!MODES.includes(scoringMode)) {
      throw new GameError(`режим должен быть одним из: ${MODES.join(', ')}`);
    }
    next.scoring_mode = scoringMode;
  }
  if (questionTimeMs !== undefined) {
    const ms = Number(questionTimeMs);
    if (!Number.isFinite(ms) || ms < 5000 || ms > 600000) {
      throw new GameError('время на вопрос: от 5 до 600 секунд');
    }
    next.question_time_ms = Math.round(ms);
  }
  if (revealMs !== undefined) {
    const ms = Number(revealMs);
    if (!Number.isFinite(ms) || ms < 1000 || ms > 120000) {
      throw new GameError('показ ответа: от 1 до 120 секунд');
    }
    next.reveal_ms = Math.round(ms);
  }
  db.prepare(
    'UPDATE games SET scoring_mode = ?, question_time_ms = ?, reveal_ms = ? WHERE id = ?'
  ).run(next.scoring_mode, next.question_time_ms, next.reveal_ms, code);
  return getGame(db, code);
}

export function setScoringMode(db, mode, room = DEFAULT_ROOM) {
  return updateSettings(db, { scoringMode: mode }, room);
}

/** Старт игры админом: 3…7 команд, у всех по 6 вопросов. */
export function startGame(db, { mode } = {}, room = DEFAULT_ROOM) {
  const code = normRoom(room);
  const game = getGame(db, code);
  if (game.status !== 'questions') {
    throw new GameError('игру можно стартовать только из лобби', { status: 409 });
  }
  const teams = listTeams(db, code);
  if (teams.length < TEAMS_MIN) {
    throw new GameError(`нужно минимум ${TEAMS_MIN} команды (сейчас ${teams.length})`);
  }
  if (teams.length > TEAMS_MAX) throw new GameError(`максимум ${TEAMS_MAX} команд`);
  const notReady = teams.filter((t) => t.questions_count !== QUESTIONS_PER_TEAM);
  if (notReady.length) {
    throw new GameError(
      `не все прислали пакеты: ${notReady
        .map((t) => `${t.name} (${t.questions_count}/${QUESTIONS_PER_TEAM})`)
        .join(', ')}`
    );
  }
  if (mode !== undefined && !MODES.includes(mode)) {
    throw new GameError(`режим должен быть одним из: ${MODES.join(', ')}`);
  }
  const now = Date.now();
  db.prepare(
    `UPDATE games SET status = 'playing', team_count = ?, scoring_mode = ?,
       current_round = 1, current_slot = 0,
       phase = 'question', phase_started_at_ms = ?, deadline_at_ms = ?
     WHERE id = ?`
  ).run(teams.length, mode ?? game.scoring_mode, now, now + game.question_time_ms, code);
  return getGame(db, code);
}

/** Текущий вопрос (round = current_round, slot = current_slot) или null. */
export function getCurrentQuestion(db, game = getGame(db)) {
  if (game.status !== 'playing') return null;
  return (
    db
      .prepare(
        `SELECT q.*, t.name AS author_name
           FROM questions q JOIN teams t ON t.id = q.author_team_id
          WHERE q.game_id = ? AND q.round_no = ? AND q.slot_no = ?`
      )
      .get(game.id, game.current_round, game.current_slot) ?? null
  );
}

export function totalQuestions(game) {
  return ROUNDS * game.team_count;
}

export function questionNumber(game, q) {
  return (q.round_no - 1) * game.team_count + q.slot_no + 1;
}

/** Ответ команды на текущий вопрос (можно переписать до фиксации / конца таймера). */
export function submitAnswer(db, token, rawAnswer, { pass = false } = {}) {
  const team = teamByToken(db, token);
  const room = team.game_id || DEFAULT_ROOM;
  processDue(db, Date.now(), room);
  const game = getGame(db, room);
  if (game.status !== 'playing') throw new GameError('игра не идёт', { status: 409 });
  const q = getCurrentQuestion(db, game);
  if (!q) throw new GameError('нет активного вопроса', { status: 409 });
  if (game.phase !== 'question' || q.finalized_at) {
    throw new GameError('время на ответ вышло', { status: 409 });
  }
  if (game.paused_at_ms != null) {
    throw new GameError('пауза: ответы временно не принимаются', { status: 409 });
  }
  if (q.author_team_id === team.id) {
    throw new GameError('на свой вопрос команда не отвечает', { status: 409 });
  }
  if (pass) {
    // явный «ПАС»: команда отказалась отвечать (можно передумать и дать ответ до конца времени)
    db.prepare(
      `INSERT INTO submissions (question_id, team_id, answer_raw, is_pass, submitted_at)
       VALUES (?, ?, NULL, 1, CURRENT_TIMESTAMP)
       ON CONFLICT(question_id, team_id) DO UPDATE SET
         answer_raw = NULL, is_pass = 1, submitted_at = CURRENT_TIMESTAMP,
         is_correct = NULL, checked_at = NULL`
    ).run(q.id, team.id);
    return { questionId: q.id, answer: null, pass: true };
  }
  const answer = String(rawAnswer ?? '').trim();
  if (!answer) throw new GameError('пустой ответ');
  if (answer.length > 300) throw new GameError('ответ длиннее 300 символов');
  db.prepare(
    `INSERT INTO submissions (question_id, team_id, answer_raw, is_pass, submitted_at)
     VALUES (?, ?, ?, 0, CURRENT_TIMESTAMP)
     ON CONFLICT(question_id, team_id) DO UPDATE SET
       answer_raw = excluded.answer_raw, is_pass = 0, submitted_at = CURRENT_TIMESTAMP,
       is_correct = NULL, checked_at = NULL`
  ).run(q.id, team.id, answer);
  return { questionId: q.id, answer };
}

/**
 * Зафиксировать текущий вопрос: автопроверка зачётом LQUIZ (+ overrides
 * {teamId: true|false} от ведущего), score_events по awardQuestion,
 * переход в фазу показа ответа (phase='reveal'); следующий вопрос —
 * advanceAfterReveal() / processDue().
 */
export function finalizeQuestion(db, { overrides, now = Date.now(), room = DEFAULT_ROOM } = {}) {
  const code = normRoom(room);
  const game = getGame(db, code);
  if (game.status !== 'playing') throw new GameError('игра не идёт', { status: 409 });
  if (game.phase !== 'question') throw new GameError('вопрос уже зафиксирован', { status: 409 });
  const q = getCurrentQuestion(db, game);
  if (!q) throw new GameError('нет активного вопроса', { status: 409 });
  if (q.finalized_at) throw new GameError('вопрос уже зафиксирован', { status: 409 });
  const answering = answeringFor(game.team_count);
  const teams = db.prepare('SELECT * FROM teams WHERE game_id = ? ORDER BY position, id').all(code);
  const answerTeams = teams.filter((t) => t.id !== q.author_team_id);
  let result;
  db.exec('BEGIN');
  try {
    // кто не успел ответить — получает пустой ответ (неверно)
    for (const t of answerTeams) {
      const exists = db
        .prepare('SELECT id FROM submissions WHERE question_id = ? AND team_id = ?')
        .get(q.id, t.id);
      if (!exists) {
        db.prepare(
          `INSERT INTO submissions (question_id, team_id, answer_raw, is_correct, checked_at)
           VALUES (?, ?, NULL, 0, CURRENT_TIMESTAMP)`
        ).run(q.id, t.id);
      }
    }
    const subs = db
      .prepare(
        `SELECT s.*, t.name AS team_name FROM submissions s
           JOIN teams t ON t.id = s.team_id
          WHERE s.question_id = ? ORDER BY t.position`
      )
      .all(q.id);
    const correctTeamIds = [];
    const results = [];
    for (const s of subs) {
      if (s.team_id === q.author_team_id) continue;
      const auto = Number(s.is_pass) === 1
        ? false
        : isAcceptedAnswer(s.answer_raw ?? '', q.answer, q.accepted_answers, q.rejected_answers);
      const hasOverride =
        overrides &&
        typeof overrides === 'object' &&
        Object.prototype.hasOwnProperty.call(overrides, String(s.team_id));
      const isCorrect = hasOverride ? Boolean(overrides[String(s.team_id)]) : auto;
      db.prepare('UPDATE submissions SET is_correct = ?, checked_at = CURRENT_TIMESTAMP WHERE id = ?').run(
        isCorrect ? 1 : 0,
        s.id
      );
      if (isCorrect) correctTeamIds.push(s.team_id);
      results.push({
        teamId: s.team_id,
        teamName: s.team_name,
        answer: s.answer_raw,
        autoCorrect: auto,
        isCorrect,
      });
    }
    const k = correctTeamIds.length;
    const awards = awardQuestion(k, {
      authorTeamId: q.author_team_id,
      correctTeamIds,
      answering,
      mode: game.scoring_mode,
    });
    db.prepare('DELETE FROM score_events WHERE question_id = ?').run(q.id);
    for (const a of awards) {
      db.prepare(
        `INSERT INTO score_events (game_id, question_id, team_id, role, points, correct_count)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(code, q.id, a.teamId, a.role, a.points, k);
    }
    db.prepare('UPDATE questions SET finalized_at = CURRENT_TIMESTAMP WHERE id = ?').run(q.id);
    db.prepare(
      `UPDATE games SET phase = 'reveal', phase_started_at_ms = ?, deadline_at_ms = NULL,
         paused_at_ms = NULL, pause_remaining_ms = NULL WHERE id = ?`
    ).run(now, code);
    db.exec('COMMIT');
    result = {
      k,
      answering,
      mode: game.scoring_mode,
      results,
      awards,
      phase: 'reveal',
      revealMs: game.reveal_ms,
      revealEndsAtMs: now + game.reveal_ms,
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return result;
}

/**
 * Конец фазы показа ответа → следующий вопрос (phase='question', новый дедлайн)
 * или финал (status='finished'). force=true — ведущий нажал «Дальше» не дожидаясь таймера.
 */
export function advanceAfterReveal(db, { force = false, now = Date.now(), room = DEFAULT_ROOM } = {}) {
  const code = normRoom(room);
  const game = getGame(db, code);
  if (game.status !== 'playing') throw new GameError('игра не идёт', { status: 409 });
  if (game.phase !== 'reveal') throw new GameError('сейчас не фаза показа ответа', { status: 409 });
  const revealEnd = (game.phase_started_at_ms ?? 0) + game.reveal_ms;
  if (!force && now < revealEnd) {
    return { game, advanced: false, finished: false };
  }
  let round = game.current_round;
  let slot = game.current_slot + 1;
  if (slot >= game.team_count) {
    slot = 0;
    round += 1;
  }
  if (round > ROUNDS) {
    db.prepare(
      `UPDATE games SET status = 'finished', deadline_at_ms = NULL,
         paused_at_ms = NULL, pause_remaining_ms = NULL WHERE id = ?`
    ).run(code);
    return { game: getGame(db, code), advanced: true, finished: true };
  }
  db.prepare(
    `UPDATE games SET current_round = ?, current_slot = ?, phase = 'question',
       phase_started_at_ms = ?, deadline_at_ms = ?,
       paused_at_ms = NULL, pause_remaining_ms = NULL WHERE id = ?`
  ).run(round, slot, now, now + game.question_time_ms, code);
  return { game: getGame(db, code), advanced: true, finished: false };
}

/**
 * Поставить текущий вопрос на паузу (только фаза 'question', вопрос не закрыт):
 * дедлайн снимается, остаток сохраняется в pause_remaining_ms.
 */
export function pauseQuestion(db, { now = Date.now(), room = DEFAULT_ROOM } = {}) {
  const code = normRoom(room);
  const game = getGame(db, code);
  if (game.status !== 'playing') throw new GameError('игра не идёт', { status: 409 });
  if (game.phase !== 'question') {
    throw new GameError('пауза возможна только во время вопроса', { status: 409 });
  }
  const q = getCurrentQuestion(db, game);
  if (!q) throw new GameError('нет активного вопроса', { status: 409 });
  if (q.finalized_at) throw new GameError('вопрос уже зафиксирован', { status: 409 });
  if (game.paused_at_ms != null) throw new GameError('уже на паузе', { status: 409 });
  const remaining = Math.max(0, (game.deadline_at_ms ?? now) - now);
  db.prepare(
    'UPDATE games SET paused_at_ms = ?, pause_remaining_ms = ?, deadline_at_ms = NULL WHERE id = ?'
  ).run(now, remaining, code);
  return { game: getGame(db, code), remainingMs: remaining };
}

/** Снять паузу: отсчёт времени на ответ продолжается с оставшегося. */
export function resumeQuestion(db, { now = Date.now(), room = DEFAULT_ROOM } = {}) {
  const code = normRoom(room);
  const game = getGame(db, code);
  if (game.status !== 'playing') throw new GameError('игра не идёт', { status: 409 });
  if (game.paused_at_ms == null) throw new GameError('сейчас не пауза', { status: 409 });
  const remaining = Math.max(0, game.pause_remaining_ms ?? 0);
  db.prepare(
    'UPDATE games SET paused_at_ms = NULL, pause_remaining_ms = NULL, deadline_at_ms = ? WHERE id = ?'
  ).run(now + remaining, code);
  return { game: getGame(db, code), remainingMs: remaining };
}

/**
 * Довести игру до актуального состояния по часам (без таймеров, лениво):
 * время вопроса вышло → автозакрытие (finalizeQuestion); показ ответа закончился →
 * следующий вопрос. Возвращает актуальную игру.
 */
export function processDue(db, now = Date.now(), room = DEFAULT_ROOM) {
  const code = normRoom(room);
  // запас итераций: даже после долгого простоя сервера довести всю партию
  const maxSteps = 2 * ROUNDS * TEAMS_MAX + 4;
  for (let guard = 0; guard < maxSteps; guard += 1) {
    const game = getGame(db, code);
    if (game.status !== 'playing') return game;
    if (game.phase === 'question') {
      if (game.deadline_at_ms != null && now >= game.deadline_at_ms) {
        finalizeQuestion(db, { now, room: code });
        continue;
      }
      return game;
    }
    if (game.phase === 'reveal') {
      if (now >= (game.phase_started_at_ms ?? 0) + game.reveal_ms) {
        advanceAfterReveal(db, { force: true, now, room: code });
        continue;
      }
      return game;
    }
    return game;
  }
  return getGame(db, code);
}

export function leaderboard(db, room = DEFAULT_ROOM) {
  const code = normRoom(room);
  return db
    .prepare(
      `SELECT t.id AS teamId, t.name AS name, t.position AS position, t.is_bot AS isBot,
              COALESCE(SUM(e.points), 0) AS points
         FROM teams t LEFT JOIN score_events e ON e.team_id = t.id
        WHERE t.game_id = ?
        GROUP BY t.id
        ORDER BY points DESC, t.position`
    )
    .all(code)
    .map((r) => ({ ...r, isBot: Boolean(r.isBot) }));
}

/** Архив сыгранных партий (последние сверху). */
export function listArchives(db, limit = 20, room = DEFAULT_ROOM) {
  const code = normRoom(room);
  return db
    .prepare(
      `SELECT id, game_id AS room, archived_at_ms AS archivedAtMs, team_count AS teamCount,
              scoring_mode AS scoringMode, leaderboard AS leaderboardJson, payload AS payloadJson
         FROM games_archive WHERE game_id = ? ORDER BY id DESC LIMIT ?`
    )
    .all(code, limit)
    .map((r) => ({
      id: r.id,
      archivedAtMs: r.archivedAtMs,
      teamCount: r.teamCount,
      scoringMode: r.scoringMode,
      leaderboard: safeJson(r.leaderboardJson) ?? [],
      payload: safeJson(r.payloadJson) ?? null,
    }));
}

/**
 * Начать новую партию: финишировавшую игру сохраняем в games_archive и чистим
 * команды/пакеты/вопросы/ответы/очки; лобби без начатой игры — просто чистим.
 * Пока игра идёт ('playing') — отказ 409.
 */
export function newGame(db, { now = Date.now(), room = DEFAULT_ROOM } = {}) {
  const code = normRoom(room);
  const game = getGame(db, code);
  if (game.status === 'playing') {
    throw new GameError('нельзя начать новую игру, пока идёт текущая', { status: 409 });
  }
  let archived = null;
  db.exec('BEGIN');
  try {
    if (game.status === 'finished') {
      const lb = leaderboard(db, code);
      const teams = db
        .prepare('SELECT id, name, position FROM teams WHERE game_id = ? ORDER BY position, id')
        .all(code);
      const questions = db
        .prepare(
          `SELECT q.round_no, q.slot_no, q.text, q.answer, q.accepted_answers, q.commentary,
                  t.name AS author, q.finalized_at
             FROM questions q JOIN teams t ON t.id = q.author_team_id
            WHERE q.game_id = ?
            ORDER BY q.round_no, q.slot_no`
        )
        .all(code);
      const payload = {
        game: {
          createdAt: game.created_at,
          teamCount: game.team_count,
          scoringMode: game.scoring_mode,
          questionTimeMs: game.question_time_ms,
          revealMs: game.reveal_ms,
          finishedAtMs: now,
        },
        teams: teams.map((t) => ({ name: t.name, position: t.position })),
        leaderboard: lb,
        questions,
      };
      const res = db
        .prepare(
          `INSERT INTO games_archive (game_id, archived_at_ms, team_count, scoring_mode, leaderboard, payload)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(code, now, game.team_count, game.scoring_mode, JSON.stringify(lb), JSON.stringify(payload));
      archived = { id: Number(res.lastInsertRowid), leaderboard: lb };
    }
    // чистим содержимое партии этой комнаты (порядок важен для FK)
    db.prepare('DELETE FROM score_events WHERE game_id = ?').run(code);
    db.prepare(
      'DELETE FROM submissions WHERE question_id IN (SELECT id FROM questions WHERE game_id = ?)'
    ).run(code);
    db.prepare('DELETE FROM questions WHERE game_id = ?').run(code);
    db.prepare('DELETE FROM packages WHERE team_id IN (SELECT id FROM teams WHERE game_id = ?)').run(code);
    db.prepare('DELETE FROM teams WHERE game_id = ?').run(code);
    db.prepare(
      `UPDATE games SET status = 'questions', team_count = 6,
         current_round = 0, current_slot = 0, phase = 'question',
         deadline_at_ms = NULL, phase_started_at_ms = NULL,
         paused_at_ms = NULL, pause_remaining_ms = NULL
       WHERE id = ?`
    ).run(code);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { archived, game: getGame(db, code) };
}

/** Публичное состояние для экрана зала (/screen): ответ скрыт до фиксации вопроса. */
export function publicState(db, room = DEFAULT_ROOM) {
  const code = normRoom(room);
  const game = processDue(db, Date.now(), code);
  const teams = listTeams(db, code);
  const q = getCurrentQuestion(db, game);
  let question = null;
  if (q) {
    const k = q.finalized_at
      ? db
          .prepare('SELECT COUNT(*) AS c FROM submissions WHERE question_id = ? AND is_correct = 1')
          .get(q.id).c
      : null;
    question = {
      round: q.round_no,
      slot: q.slot_no,
      number: questionNumber(game, q),
      total: totalQuestions(game),
      authorName: q.author_name,
      text: q.text,
      mediaUrl: q.media_file ? `/media/${q.media_file}` : null,
      mediaKind: q.media_kind ?? null,
      finalized: Boolean(q.finalized_at),
      answer: q.finalized_at ? q.answer : null,
      accepted: q.finalized_at ? q.accepted_answers : null,
      commentary: q.finalized_at ? q.commentary : null,
      k,
      answering: answeringFor(game.team_count),
    };
  }
  return {
    status: game.status,
    room: game.id,
    game: {
      status: game.status,
      teamCount: game.team_count,
      scoringMode: game.scoring_mode,
      currentRound: game.current_round,
      currentSlot: game.current_slot,
      totalQuestions: totalQuestions(game),
      ...timingOf(game),
    },
    teams: teams.map((t) => ({
      name: t.name,
      isBot: Boolean(t.is_bot),
      submitted: t.questions_count === QUESTIONS_PER_TEAM,
    })),
    question,
    leaderboard: leaderboard(db, code),
  };
}

/** Тайминги текущей фазы: остаток времени на ответ / показ ответа. */
function timingOf(game, now = Date.now()) {
  const playing = game.status === 'playing';
  const paused = playing && game.paused_at_ms != null;
  return {
    phase: game.phase,
    paused,
    questionTimeMs: game.question_time_ms,
    revealMs: game.reveal_ms,
    timeLeftMs:
      playing && game.phase === 'question'
        ? paused
          ? Math.max(0, game.pause_remaining_ms ?? 0)
          : game.deadline_at_ms != null
            ? Math.max(0, game.deadline_at_ms - now)
            : 0
        : 0,
    revealLeftMs:
      playing && game.phase === 'reveal' && game.phase_started_at_ms != null
        ? Math.max(0, game.phase_started_at_ms + game.reveal_ms - now)
        : 0,
    deadlineAtMs: paused ? null : game.deadline_at_ms ?? null,
    serverNowMs: now,
  };
}

/** Состояние для страницы команды. */
export function teamState(db, token) {
  const team = teamByToken(db, token);
  const room = team.game_id || DEFAULT_ROOM;
  const game = processDue(db, Date.now(), room);
  const teams = listTeams(db, room);
  const pkg = db.prepare('SELECT * FROM packages WHERE team_id = ?').get(team.id);
  const meta = pkg?.meta ? safeJson(pkg.meta) : null;
  const q = getCurrentQuestion(db, game);
  let question = null;
  if (q) {
    const mine = db
      .prepare('SELECT * FROM submissions WHERE question_id = ? AND team_id = ?')
      .get(q.id, team.id);
    const events = q.finalized_at
      ? db
          .prepare('SELECT team_id AS teamId, role, points FROM score_events WHERE question_id = ?')
          .all(q.id)
      : [];
    const k = q.finalized_at
      ? db.prepare('SELECT COUNT(*) AS c FROM submissions WHERE question_id = ? AND is_correct = 1').get(q.id).c
      : null;
    const myEvent = events.find((e) => e.teamId === team.id) ?? null;
    question = {
      round: q.round_no,
      slot: q.slot_no,
      number: questionNumber(game, q),
      total: totalQuestions(game),
      isAuthor: q.author_team_id === team.id,
      authorName: q.author_name,
      text: q.text,
      mediaUrl: q.media_file ? `/media/${q.media_file}` : null,
      mediaKind: q.media_kind ?? null,
      finalized: Boolean(q.finalized_at),
      myAnswer: mine?.answer_raw ?? null,
      myPass: Boolean(mine?.is_pass),
      myCorrect: mine ? (mine.is_correct === null ? null : Boolean(mine.is_correct)) : null,
      answer: q.finalized_at ? q.answer : null,
      accepted: q.finalized_at ? q.accepted_answers : null,
      commentary: q.finalized_at ? q.commentary : null,
      k,
      myPoints: myEvent ? myEvent.points : 0,
    };
  }
  return {
    room: game.id,
    team: { id: team.id, name: team.name, position: team.position, isBot: Boolean(team.is_bot) },
    game: {
      status: game.status,
      teamCount: game.team_count,
      scoringMode: game.scoring_mode,
      currentRound: game.current_round,
      currentSlot: game.current_slot,
      totalQuestions: totalQuestions(game),
      ...timingOf(game),
    },
    teams: teams.map((t) => ({
      id: t.id,
      name: t.name,
      position: t.position,
      isBot: Boolean(t.is_bot),
      submitted: t.questions_count === QUESTIONS_PER_TEAM,
    })),
    package: pkg
      ? {
          submitted: true,
          format: pkg.format,
          questionsCount: meta?.questionsCount ?? 0,
          warnings: meta?.warnings ?? [],
          filename: meta?.filename ?? null,
          difficulty: meta?.difficulty ?? null,
          duplicates: meta?.duplicates ?? 0,
          source: meta?.source ?? null,
          json: pkg.format === 'json' ? pkg.payload : null,
          submittedAt: pkg.submitted_at,
        }
      : { submitted: false },
    question,
    leaderboard: leaderboard(db, room),
  };
}

/** Состояние для админки: команды, текущий вопрос с ответами, лидерборд. */
export function adminState(db, room = DEFAULT_ROOM) {
  const code = normRoom(room);
  const game = processDue(db, Date.now(), code);
  const teams = listTeams(db, code);
  const q = getCurrentQuestion(db, game);
  let question = null;
  if (q) {
    const answeringTeams = teams.filter((t) => t.id !== q.author_team_id);
    const subs = db
      .prepare(
        `SELECT s.*, t.name AS team_name FROM submissions s
           JOIN teams t ON t.id = s.team_id
          WHERE s.question_id = ? ORDER BY t.position`
      )
      .all(q.id);
    const byTeam = new Map(subs.map((s) => [s.team_id, s]));
    const rows = answeringTeams.map((t) => {
      const s = byTeam.get(t.id);
      const answer = s?.answer_raw ?? null;
      const isPass = Boolean(s?.is_pass);
      const autoCorrect = s && !isPass
        ? isAcceptedAnswer(answer ?? '', q.answer, q.accepted_answers, q.rejected_answers)
        : false;
      return {
        teamId: t.id,
        teamName: t.name,
        submitted: Boolean(s && s.submitted_at),
        answer,
        isPass,
        isCorrect: s ? (s.is_correct === null ? null : Boolean(s.is_correct)) : null,
        autoCorrect,
      };
    });
    const events = db
      .prepare(
        `SELECT e.team_id AS teamId, t.name AS teamName, e.role AS role, e.points AS points
           FROM score_events e JOIN teams t ON t.id = e.team_id
          WHERE e.question_id = ? ORDER BY e.role, t.position`
      )
      .all(q.id);
    const k = q.finalized_at
      ? db.prepare('SELECT COUNT(*) AS c FROM submissions WHERE question_id = ? AND is_correct = 1').get(q.id).c
      : null;
    question = {
      id: q.id,
      round: q.round_no,
      slot: q.slot_no,
      number: questionNumber(game, q),
      total: totalQuestions(game),
      authorTeamId: q.author_team_id,
      authorName: q.author_name,
      text: q.text,
      mediaUrl: q.media_file ? `/media/${q.media_file}` : null,
      mediaKind: q.media_kind ?? null,
      answer: q.answer,
      accepted_answers: q.accepted_answers,
      rejected_answers: q.rejected_answers,
      commentary: q.commentary,
      finalized: Boolean(q.finalized_at),
      submissions: rows,
      k,
      answering: answeringFor(game.team_count),
      events,
    };
  }
  const ready = teams.filter((t) => t.questions_count === QUESTIONS_PER_TEAM).length;
  const notReady = teams.filter((t) => t.questions_count !== QUESTIONS_PER_TEAM);
  let startHint = null;
  if (game.status === 'questions') {
    if (teams.length < TEAMS_MIN) startHint = `нужно минимум ${TEAMS_MIN} команды (сейчас ${teams.length})`;
    else if (notReady.length) startHint = `ждут пакеты: ${notReady.map((t) => t.name).join(', ')}`;
    else startHint = null;
  }
  const roomRow = db.prepare('SELECT id, title FROM rooms WHERE id = ?').get(code);
  return {
    room: { id: game.id, title: roomRow?.title ?? null },
    rooms: listRooms(db),
    game: {
      id: game.id,
      status: game.status,
      teamCount: teams.length,
      scoringMode: game.scoring_mode,
      currentRound: game.current_round,
      currentSlot: game.current_slot,
      totalQuestions: ROUNDS * teams.length,
      ...timingOf(game),
    },
    canFinalize: game.status === 'playing' && game.phase === 'question' && Boolean(question),
    canNext: game.status === 'playing' && game.phase === 'reveal',
    canPause:
      game.status === 'playing' &&
      game.phase === 'question' &&
      Boolean(question) &&
      !question.finalized &&
      game.paused_at_ms == null,
    canResume: game.status === 'playing' && game.paused_at_ms != null,
    archive: listArchives(db, 20, code),
    teams: teams.map((t) => ({
      id: t.id,
      name: t.name,
      position: t.position,
      isBot: Boolean(t.is_bot),
      submitted: t.questions_count === QUESTIONS_PER_TEAM,
      questionsCount: t.questions_count,
      format: t.format ?? null,
      warnings: t.meta ? safeJson(t.meta)?.warnings ?? [] : [],
      difficulty: t.meta ? safeJson(t.meta)?.difficulty ?? null : null,
      duplicates: t.meta ? safeJson(t.meta)?.duplicates ?? 0 : 0,
      source: t.meta ? safeJson(t.meta)?.source ?? null : null,
      submittedAt: t.package_submitted_at ?? null,
    })),
    canStart:
      game.status === 'questions' &&
      teams.length >= TEAMS_MIN &&
      teams.length <= TEAMS_MAX &&
      ready === teams.length,
    startHint,
    question,
    leaderboard: leaderboard(db, code),
  };
}

// ---------------- ботовые команды ----------------

export function shuffled(list) {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = randomBytes(1)[0] % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function nextBotName(teams) {
  const names = new Set(teams.map((t) => t.name.toLowerCase()));
  for (let i = 1; i < 100; i += 1) {
    const name = `Бот ${i}`;
    if (!names.has(name.toLowerCase())) return name;
  }
  return `Бот ${randomBytes(2).toString('hex')}`;
}

/**
 * Добавить ботовых команд в лобби (только до старта). Пакет бота — 6 случайных
 * вопросов из банка LQUIZ (без медиа, проходящих валидатор, без повторов в комнате).
 */
export function addBotTeams(db, { count = 1, room = DEFAULT_ROOM, bank = null, mediaDir = null } = {}) {
  const code = normRoom(room);
  const game = getGame(db, code);
  if (game.status !== 'questions') {
    throw new GameError('ботов можно добавлять только в лобби', { status: 409 });
  }
  if (!bank || !bank.available) {
    throw new GameError('банк LQUIZ не найден — боту неоткуда взять вопросы (DIM_BANK_DB)', {
      status: 409,
    });
  }
  const n = Math.max(1, Math.min(TEAMS_MAX, Math.floor(Number(count) || 1)));
  const teamsNow = listTeams(db, code);
  if (teamsNow.length + n > TEAMS_MAX) {
    throw new GameError(`максимум ${TEAMS_MAX} команд (сейчас ${teamsNow.length})`, { status: 409 });
  }
  const usedNorms = new Set(
    db
      .prepare('SELECT text FROM questions WHERE game_id = ?')
      .all(code)
      .map((q) => normKey(q.text))
  );
  const pool = (bank.entries ?? []).filter(
    (e) =>
      !e.needsMedia &&
      validateQuestion({
        text: e.text,
        answer: e.answer,
        accepted_answers: e.acceptedAnswers ?? undefined,
      }).length === 0
  );
  const added = [];
  for (let k = 0; k < n; k += 1) {
    const fresh = pool.filter((e) => !usedNorms.has(normKey(e.text)));
    if (fresh.length < QUESTIONS_PER_TEAM) {
      throw new GameError('в банке LQUIZ недостаточно подходящих вопросов для бота', { status: 409 });
    }
    const picked = shuffled(fresh).slice(0, QUESTIONS_PER_TEAM);
    const questions = picked.map((e) => ({
      text: e.text,
      answer: e.answer,
      accepted_answers: e.acceptedAnswers ?? undefined,
      rejected_answers: e.rejectedAnswers ?? undefined,
      commentary: null,
    }));
    const current = listTeams(db, code);
    const name = nextBotName(current);
    const token = randomBytes(12).toString('hex');
    const res = db
      .prepare('INSERT INTO teams (game_id, name, token, is_bot, position) VALUES (?, ?, ?, 1, ?)')
      .run(code, name, token, current.length);
    const teamId = Number(res.lastInsertRowid);
    try {
      submitPackage(
        db,
        token,
        { format: 'json', json: JSON.stringify({ team: name, questions }) },
        { mediaDir, bank: null }
      );
    } catch (error) {
      try {
        db.prepare('DELETE FROM questions WHERE game_id = ? AND author_team_id = ?').run(code, teamId);
        db.prepare('DELETE FROM packages WHERE team_id = ?').run(teamId);
        db.prepare('DELETE FROM teams WHERE id = ?').run(teamId);
      } catch {
        /* чистим как получится */
      }
      throw error;
    }
    for (const e of picked) usedNorms.add(normKey(e.text));
    added.push({ id: teamId, name, isBot: true });
  }
  return { added, teams: listTeams(db, code) };
}

/** Убрать бота из лобби: только последнего по позиции (иначе сломаются слоты раунда). */
export function removeBotTeam(db, teamId, room = DEFAULT_ROOM) {
  const code = normRoom(room);
  const game = getGame(db, code);
  if (game.status !== 'questions') {
    throw new GameError('убирать ботов можно только в лобби', { status: 409 });
  }
  const team = db
    .prepare('SELECT * FROM teams WHERE id = ? AND game_id = ?')
    .get(Number(teamId), code);
  if (!team) throw new GameError('команда не найдена', { status: 404 });
  if (!team.is_bot) throw new GameError('это не ботовая команда', { status: 409 });
  const lastPos = db.prepare('SELECT MAX(position) AS p FROM teams WHERE game_id = ?').get(code).p;
  if (team.position !== lastPos) {
    throw new GameError('можно убрать только последнего бота', { status: 409 });
  }
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM questions WHERE game_id = ? AND author_team_id = ?').run(code, team.id);
    db.prepare('DELETE FROM packages WHERE team_id = ?').run(team.id);
    db.prepare('DELETE FROM teams WHERE id = ?').run(team.id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { removed: team.id, name: team.name };
}
