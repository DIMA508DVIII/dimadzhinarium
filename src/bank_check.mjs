// ===================================================================
//  bank_check.mjs — проверка вопросов команды против банка LQUIZ и
//  оценка сложности (эвристика, без внешних зависимостей).
//
//  Банк (improved/hermes_chgk.db) в репозиторий игры не входит: путь —
//  --bank <файл> (CLI) / DIM_BANK_DB / ../improved/hermes_chgk.db;
//  если файла нет — проверки дублей пропускаются, сложность считается.
//
//  Что делает:
//    * точные дубли текста вопроса против банка (нормализация: регистр,
//      ё→е, пунктуация, пробелы);
//    * похожие вопросы: шинглы слов (униграммы + биграммы), коэффициент
//      Жаккара и вложенность (сокращённая/расширенная копия);
//    * оценка сложности 1…5: длина текста, раздатка/медиа, игровой формат
//      (дуплет/блиц/«вопрос от …»), замены/анаграммы, латиница, варианты
//      зачёта, длина ответа.
// ===================================================================
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const DUPLICATE_NEAR_THRESHOLD = 0.8; // Жаккар шинглов
export const DUPLICATE_CONTAIN_THRESHOLD = 0.85; // вложенность (копия с правками)
export const DIFFICULTY_MIN = 1;
export const DIFFICULTY_MAX = 5;

const MEDIA_RE = /раздаточн|внимание на экран|на экране|на фото|на рисунке|на картинке|изображен|перед вами/i;
const FORMAT_RE = /дуплет|блиц|вопросы по \d+ секунд|вопрос от\s+[А-ЯЁA-Z]|минута на обсуждение/i;
const TRICK_RE = /замен|пропущен[аоы]? (одна |две )?букв|перестав|анаграмм|каламбур|шифр|ребус|икс|игрек/i;
const REPLACE_RE = /(?:^|[^а-яёa-z])(?:ИКС|ИГРЕК|ОН|ОНА|ОНО|ОНИ)(?:[^а-яёa-z]|$)/;

/** Нормализация текста для сравнения: регистр, ё→е, без пунктуации, пробелы. */
export function normKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Шинглы слов (униграммы + биграммы) для оценки похожести. */
export function shinglesOf(text) {
  const words = normKey(text).split(' ').filter(Boolean);
  const set = new Set();
  for (let i = 0; i < words.length; i += 1) {
    set.add(words[i]);
    if (i + 1 < words.length) set.add(`${words[i]} ${words[i + 1]}`);
  }
  return set;
}

export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/** Вложенность: доля меньшего множества, входящая в большее (ловит сокращённые копии). */
export function containment(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / Math.min(a.size, b.size);
}

/**
 * Загрузить банк вопросов LQUIZ (только чтение). Файла нет / ошибка → available:false.
 * @returns {{available:boolean, path:string|null, count:number, error?:string, entries:Array, byNorm:Map}}
 */
export function loadBank(bankPath) {
  const empty = { available: false, path: bankPath ?? null, count: 0, entries: [], byNorm: new Map() };
  if (!bankPath || !existsSync(bankPath)) return empty;
  let db = null;
  try {
    db = new DatabaseSync(bankPath, { readOnly: true });
    const rows = db
      .prepare(
        'SELECT question_text, answer, package_id, accepted_answers, rejected_answers, needs_media FROM question_bank'
      )
      .all();
    const entries = [];
    const byNorm = new Map();
    for (const row of rows) {
      const text = String(row.question_text ?? '').trim();
      const norm = normKey(text);
      if (!norm) continue;
      const entry = {
        text,
        norm,
        answer: String(row.answer ?? '').trim() || null,
        packageId: row.package_id ?? null,
        acceptedAnswers: row.accepted_answers ?? null,
        rejectedAnswers: row.rejected_answers ?? null,
        needsMedia: Number(row.needs_media) === 1,
        shingles: shinglesOf(text),
      };
      entries.push(entry);
      if (!byNorm.has(norm)) byNorm.set(norm, []);
      byNorm.get(norm).push(entry);
    }
    return { available: true, path: bankPath, count: entries.length, entries, byNorm };
  } catch (error) {
    return { ...empty, error: error.message };
  } finally {
    try {
      db?.close();
    } catch {
      /* уже закрыта */
    }
  }
}

/**
 * Найти дубли вопроса в банке: точный (normKey) или похожий (Жаккар / вложенность).
 * @returns {Array<{type:'exact'|'near', similarity:number, entry:object}>}
 */
export function findBankDuplicates(
  questionText,
  bank,
  {
    nearThreshold = DUPLICATE_NEAR_THRESHOLD,
    containThreshold = DUPLICATE_CONTAIN_THRESHOLD,
  } = {}
) {
  if (!bank || !bank.available || !bank.entries?.length) return [];
  const norm = normKey(questionText);
  if (!norm) return [];
  const exact = bank.byNorm.get(norm);
  if (exact && exact.length) {
    return exact.slice(0, 2).map((entry) => ({ type: 'exact', similarity: 1, entry }));
  }
  const sh = shinglesOf(questionText);
  if (!sh.size) return [];
  let best = null;
  for (const entry of bank.entries) {
    const sim = jaccard(sh, entry.shingles);
    if (sim < 0.3) continue; // быстрый отсев
    const cont = containment(sh, entry.shingles);
    const score = Math.max(sim, cont >= containThreshold ? cont : 0);
    if (score >= Math.min(nearThreshold, containThreshold) && (!best || score > best.score)) {
      best = { score, sim, cont, entry };
    }
  }
  if (!best) return [];
  return [
    {
      type: 'near',
      similarity: Math.round(best.score * 100) / 100,
      jaccard: Math.round(best.sim * 100) / 100,
      containment: Math.round(best.cont * 100) / 100,
      entry: best.entry,
    },
  ];
}

/** Подпись сложности по оценке 1…5 (TrueDL-подобная шкала). */
export function difficultyLabel(score) {
  if (score < 2.6) return 'лёгкий';
  if (score < 3.5) return 'средний';
  if (score < 4.2) return 'сложный';
  return 'очень сложный';
}

/** Сколько вариантов зачёта у вопроса (хвост «Зачёт:» + accepted_answers). */
function acceptedCount(q) {
  const out = new Set();
  const answer = String(q?.answer ?? '');
  const m = /Зачёт\s*:\s*([\s\S]+)$/i.exec(answer);
  if (m) {
    for (const part of m[1].split(/[;\n]/)) {
      const t = part.trim();
      if (t) out.add(t.toLowerCase());
    }
  }
  const raw = q?.accepted_answers ?? q?.accepted ?? q?.zachet;
  const parts = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[;,]/) : [];
  for (const part of parts) {
    const t = String(part ?? '').trim();
    if (t) out.add(t.toLowerCase());
  }
  return out.size;
}

/**
 * Эвристическая оценка сложности вопроса 1…5 (без модели, детерминированно).
 * База 3.2 — «средний» вопрос ЧГК; поправки за длину, медиа, форматы, трюки, ответ.
 * @returns {{score:number, label:string, reasons:string[]}}
 */
export function estimateDifficulty(q) {
  const text = String(q?.text ?? '').trim();
  const reasons = [];
  let score = 3.2;
  const len = text.length;
  if (len < 90) {
    score -= 0.7;
    reasons.push(`короткий текст (${len} симв.)`);
  } else if (len < 150) {
    score -= 0.35;
    reasons.push(`недлинный текст (${len} симв.)`);
  } else if (len > 500) {
    score += 0.7;
    reasons.push(`очень длинный текст (${len} симв.)`);
  } else if (len > 350) {
    score += 0.5;
    reasons.push(`длинный текст (${len} симв.)`);
  }
  if (q?.mediaData || q?.media_file || q?.mediaUrl || q?.image || MEDIA_RE.test(text)) {
    score += 0.4;
    reasons.push('раздатка/медиа');
  }
  if (FORMAT_RE.test(text)) {
    score += 0.3;
    reasons.push('игровой формат (дуплет/блиц/вопрос от…)');
  }
  if (TRICK_RE.test(text)) {
    score += 0.3;
    reasons.push('замены/перестановки/шифр');
  }
  if (REPLACE_RE.test(text)) {
    score += 0.15;
    reasons.push('подстановка ИКС/ОН…');
  }
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  if (latin >= 20) {
    score += 0.2;
    reasons.push('много латиницы/иностранных слов');
  }
  const accepted = acceptedCount(q);
  if (accepted > 2) {
    score += 0.2;
    reasons.push(`много вариантов зачёта (${accepted})`);
  }
  const mainAnswer = String(q?.answer ?? '')
    .split(/\n|Зачёт\s*:/i)[0]
    .trim();
  const answerWords = mainAnswer.split(/\s+/).filter(Boolean).length;
  if (answerWords >= 3 || mainAnswer.length > 28) {
    score += 0.2;
    reasons.push('длинный/составной ответ');
  } else if (answerWords === 1 && mainAnswer.length <= 8) {
    score -= 0.2;
    reasons.push('короткий ответ в одно слово');
  }
  score = Math.min(DIFFICULTY_MAX, Math.max(DIFFICULTY_MIN, Math.round(score * 10) / 10));
  return { score, label: difficultyLabel(score), reasons };
}
