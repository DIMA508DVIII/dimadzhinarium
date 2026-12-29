// ===================================================================
//  stock.mjs — запас вопросов BINGO_TG: импорт в БД (stock_questions)
//  и выдача 6 вопросов новым командам при входе в лобби.
//
//  data/questions_BINGO_TG.json — пакет BINGO_TG из банка LQUIZ
//  (212 вопросов, без медиа). При старте сервера таблица stock_questions
//  заполняется заново (замена, как у пакета memojson в LQUIZ): вопросы с
//  ошибками validateQuestion отбрасываются (таких 3 — «или» в ответе/зачёте).
//
//  dealStockPackage(): берёт 6 случайных вопросов запаса, не пересекающихся
//  с уже лежащими в комнате (вопросы других команд/ботов), и отправляет их
//  команде обычным JSON-пакетом (meta.source='stock:BINGO_TG'). Команда
//  может заменить пакет своим — повторная отправка перезаписывает.
// ===================================================================
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  DEFAULT_ROOM,
  QUESTIONS_PER_TEAM,
  GameError,
  getGame,
  shuffled,
  submitPackage,
  teamByToken,
} from './game.mjs';
import { validateQuestion } from './validate_questions.mjs';
import { estimateDifficulty, normKey } from './bank_check.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_STOCK_FILE = join(__dirname, '..', 'data', 'questions_BINGO_TG.json');
export const DEFAULT_STOCK_PACKAGE = 'BINGO_TG';

// Вопросы, которым нужна картинка-раздатка: в BINGO_TG (банк LQUIZ) медиа нет
// (media_path/needs_media пустые), а текст ссылается на «Раздаточный материал»,
// [файл.png]/[файл.jpg] или «Перед вами картина…» — без картинки такой вопрос
// не решить, поэтому в запас он не попадает.
export const STOCK_MEDIA_RE =
  /раздаточн|\[[^\]]*\.(?:png|jpe?g|gif|webp)|\.(?:png|jpe?g|gif|webp)(?:[?&\]\s]|$)|перед вами|внимание на экран|на экране|на фото|на картинке|на рисунке|на фотографии|изображен|картинк|рисун(?:ок|ка|ке)|фотограф|фотографи|портрет/i;

/** Файл запаса из env: DIM_STOCK=0/off — выключить; DIM_STOCK_FILE — свой путь. */
export function stockFileFromEnv(env = process.env) {
  const flag = String(env.DIM_STOCK ?? '').trim().toLowerCase();
  if (flag === '0' || flag === 'off' || flag === 'false' || flag === 'no') return null;
  return env.DIM_STOCK_FILE || DEFAULT_STOCK_FILE;
}

function keyOf(q, text) {
  const raw = q?.key ?? q?.question_key ?? q?.id;
  if (raw != null && String(raw).trim()) return String(raw).trim().slice(0, 120);
  return 'q_' + createHash('sha1').update(text).digest('hex').slice(0, 16);
}

/**
 * Импортировать файл запаса в таблицу stock_questions (пакет заменяется целиком).
 * @returns {{available:boolean,file:string|null,package:string|null,imported:number,skipped:number,error?:string}}
 */
export function importStock(db, filePath) {
  const empty = { available: false, file: filePath ?? null, package: null, imported: 0, skipped: 0, skippedMedia: 0 };
  if (!filePath || !existsSync(filePath)) return { ...empty, error: 'файл запаса не найден' };
  let data;
  try {
    data = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    return { ...empty, error: `JSON не разобран: ${error.message}` };
  }
  const list = Array.isArray(data) ? data : data?.questions;
  if (!Array.isArray(list)) return { ...empty, error: 'ожидается { package, questions: [...] }' };
  const pkg =
    String((Array.isArray(data) ? '' : data?.package) ?? '').trim() || DEFAULT_STOCK_PACKAGE;

  const rows = [];
  const seen = new Set();
  let skipped = 0;
  let skippedMedia = 0;
  for (const raw of list) {
    const text = String(raw?.text ?? '').trim();
    const answer = String(raw?.answer ?? '').trim();
    const q = {
      text,
      answer,
      accepted_answers: raw?.accepted_answers ?? undefined,
      rejected_answers: raw?.rejected_answers ?? undefined,
    };
    if (validateQuestion(q).length) {
      skipped += 1;
      continue;
    }
    if (STOCK_MEDIA_RE.test(text)) {
      skippedMedia += 1;
      continue;
    }
    const key = keyOf(raw, text);
    if (seen.has(key)) {
      skipped += 1;
      continue;
    }
    seen.add(key);
    rows.push({
      key,
      text,
      answer,
      accepted: raw?.accepted_answers != null ? String(raw.accepted_answers).trim() || null : null,
      rejected: raw?.rejected_answers != null ? String(raw.rejected_answers).trim() || null : null,
      commentary: raw?.commentary != null ? String(raw.commentary).trim() || null : null,
      author: raw?.author != null ? String(raw.author).trim() || null : null,
      sourceUrl: raw?.source_url != null ? String(raw.source_url).trim() || null : null,
      difficulty: estimateDifficulty({ text, answer }).score,
    });
  }
  if (!rows.length) {
    return {
      ...empty,
      file: filePath,
      package: pkg,
      skipped,
      skippedMedia,
      error: 'в файле нет подходящих вопросов',
    };
  }

  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM stock_questions WHERE package = ?').run(pkg);
    const ins = db.prepare(
      `INSERT INTO stock_questions
         (package, question_key, text, answer, accepted_answers, rejected_answers,
          commentary, author, source_url, difficulty)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const r of rows) {
      ins.run(pkg, r.key, r.text, r.answer, r.accepted, r.rejected, r.commentary, r.author, r.sourceUrl, r.difficulty);
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* уже откатан */
    }
    return { ...empty, file: filePath, package: pkg, skipped, skippedMedia, error: `импорт не удался: ${error.message}` };
  }
  return { available: true, file: filePath, package: pkg, imported: rows.length, skipped, skippedMedia };
}

/** Короткая сводка запаса в БД (для логов/health). */
export function stockInfo(db) {
  const row = db
    .prepare(
      `SELECT package, COUNT(*) AS count, ROUND(AVG(difficulty), 2) AS avgDifficulty
         FROM stock_questions GROUP BY package ORDER BY count DESC LIMIT 1`
    )
    .get();
  return row
    ? { available: true, package: row.package, count: row.count, avgDifficulty: row.avgDifficulty }
    : { available: false, package: null, count: 0, avgDifficulty: null };
}

/**
 * Выдать команде пакет из запаса: 6 вопросов без пересечений с вопросами комнаты.
 * Если команда уже прислала пакет — ничего не делает.
 * @returns {{dealt:boolean, reason?:string, source?:string, package?:string, questionsCount?:number}}
 */
export function dealStockPackage(db, token, { mediaDir = null } = {}) {
  const team = teamByToken(db, token);
  const room = team.game_id || DEFAULT_ROOM;
  const game = getGame(db, room);
  if (game.status !== 'questions') {
    throw new GameError('выдача пакета возможна только в лобби', { status: 409 });
  }
  const own = db
    .prepare('SELECT COUNT(*) AS c FROM questions WHERE game_id = ? AND author_team_id = ?')
    .get(room, team.id).c;
  if (own >= QUESTIONS_PER_TEAM) return { dealt: false, reason: 'already-submitted' };

  const top = db
    .prepare('SELECT package FROM stock_questions GROUP BY package ORDER BY COUNT(*) DESC LIMIT 1')
    .get();
  if (!top) return { dealt: false, reason: 'no-stock' };
  const pkg = top.package;

  const used = new Set(
    db
      .prepare('SELECT text FROM questions WHERE game_id = ?')
      .all(room)
      .map((q) => normKey(q.text))
  );
  const pool = db
    .prepare('SELECT * FROM stock_questions WHERE package = ? ORDER BY id')
    .all(pkg)
    .filter((r) => !used.has(normKey(r.text)));
  if (pool.length < QUESTIONS_PER_TEAM) {
    return { dealt: false, reason: 'not-enough', available: pool.length, package: pkg };
  }

  const picked = shuffled(pool).slice(0, QUESTIONS_PER_TEAM);
  const questions = picked.map((r) => ({
    text: r.text,
    answer: r.answer,
    ...(r.accepted_answers ? { accepted_answers: r.accepted_answers } : {}),
    ...(r.rejected_answers ? { rejected_answers: r.rejected_answers } : {}),
    ...(r.commentary ? { commentary: r.commentary } : {}),
  }));
  const json = JSON.stringify({ team: team.name, questions });
  const source = `stock:${pkg}`;
  const res = submitPackage(db, token, { format: 'json', json }, { mediaDir, bank: null, source });
  return {
    dealt: true,
    source,
    package: pkg,
    questionsCount: res.questionsCount,
    warnings: res.warnings,
    difficulty: res.difficulty,
  };
}
