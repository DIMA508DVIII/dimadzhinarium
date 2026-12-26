// ===================================================================
//  validate_questions.mjs — проверка пакета вопросов команды «Димаджинариума».
//
//  Зачёт — как в LQUIZ (см. src/answer_clean.mjs):
//    • answer — основной ответ (точная форма; хвост «Зачёт: …» допустим и
//      разбирается так же, как в LQUIZ);
//    • accepted_answers — альтернативы через «;» (или «,», как в LQUIZ);
//    • rejected_answers — что не засчитывать (необязательно).
//
//  Требования ведущего:
//    • форма ответа задана: точный ответ, зачёт по фамилии (accepted_answers
//      или «Зачёт: Фамилия»), пары «альфа/бета» (оба порядка в зачёте);
//    • нежелательно: «ответьте максимально точно, что произошло»,
//      «все синонимичные ответы» — форма не задана;
//    • у команды до 6 вопросов, без дублей текста.
//
//  CLI: node src/validate_questions.mjs data/questions.sample.json
//  Печатает ошибки/предупреждения, код выхода 1 при ошибках.
// ===================================================================

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cleanStoredAnswer, mainAnswerFrom, zachetFromAnswer } from './answer_clean.mjs';

export const MAX_QUESTIONS = 6;
export const MIN_TEXT_LEN = 15;
export const TEAMS_MIN = 3;
export const TEAMS_MAX = 7;

// Формулировки, которые означают «форма ответа не задана».
const BANNED_PATTERNS = [
  { re: /максимально\s+точно/i, why: '«ответьте максимально точно» — форма ответа не задана' },
  { re: /синонимичн/i, why: '«все синонимичные ответы» — форма ответа не задана' },
  { re: /все\s+синоним/i, why: '«все синонимы» — форма ответа не задана' },
  { re: /любые\s+(синоним|вариант|формулировк)/i, why: 'зачёт надо перечислить явно' },
];

// «или» как отдельное слово: \\b в JS не работает с кириллицей.
const ILI = /(?<![а-яёa-z])или(?![а-яёa-z])/i;

/** Нормализация текста для сравнения дублей. */
export function normText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Альтернативы зачёта вопроса в формате LQUIZ:
 * хвост «Зачёт: …» из answer + поле accepted_answers (строка через «;»/«,» или массив).
 */
export function acceptedOf(q) {
  const out = [];
  const z = zachetFromAnswer(q?.answer);
  if (z) out.push(...z.split(';').map((t) => t.trim()).filter(Boolean));
  const raw = q?.accepted_answers ?? q?.accepted ?? q?.zachet;
  if (Array.isArray(raw)) {
    out.push(...raw.map((x) => cleanStoredAnswer(x)).filter(Boolean));
  } else if (typeof raw === 'string') {
    out.push(
      ...raw
        .split(/[;,]/)
        .map((x) => cleanStoredAnswer(x))
        .filter(Boolean)
    );
  }
  return [...new Set(out)];
}

/** Проверка одного вопроса; возвращает массив сообщений об ошибках. */
export function validateQuestion(q) {
  const errors = [];
  if (!q || typeof q !== 'object') return ['вопрос не объект'];
  const text = String(q.text ?? '').trim();
  const answer = String(q.answer ?? '').trim();

  if (text.length < MIN_TEXT_LEN) {
    errors.push(`текст вопроса короче ${MIN_TEXT_LEN} символов`);
  }
  if (!answer) {
    errors.push('пустой answer');
    return errors;
  }
  for (const { re, why } of BANNED_PATTERNS) {
    if (re.test(text) || re.test(answer)) errors.push(why);
  }

  const main = mainAnswerFrom(answer);
  if (!main) errors.push('пустой основной ответ (после «Зачёт:»/«Комментарий:»)');
  if (ILI.test(main)) {
    errors.push('варианты ответа перечисляйте через accepted_answers / «Зачёт:», а не «или»');
  }

  const acceptedRaw = q.accepted_answers ?? q.accepted ?? q.zachet;
  if (
    acceptedRaw !== undefined &&
    acceptedRaw !== null &&
    typeof acceptedRaw !== 'string' &&
    !Array.isArray(acceptedRaw)
  ) {
    errors.push('accepted_answers должен быть строкой через «;» (как в LQUIZ) или массивом');
  }
  const accepted = acceptedOf(q);
  if (accepted.length > 0 && accepted.some((a) => ILI.test(a))) {
    errors.push('в зачёте «или» — разделяйте варианты «;»');
  }
  return errors;
}

/** Проверка пакета одной команды: { team, questions: [...] }. */
export function validatePackage(pkg) {
  const errors = [];
  const warnings = [];
  if (!pkg || typeof pkg !== 'object') return { errors: ['пакет не объект'], warnings };
  if (!String(pkg.team ?? '').trim()) errors.push('не указана команда (team)');
  const qs = Array.isArray(pkg.questions) ? pkg.questions : null;
  if (!qs) {
    errors.push('нет массива questions');
    return { errors, warnings };
  }
  if (qs.length > MAX_QUESTIONS) {
    errors.push(`вопросов ${qs.length} > ${MAX_QUESTIONS}`);
  }
  if (qs.length < MAX_QUESTIONS) {
    warnings.push(`вопросов ${qs.length} < ${MAX_QUESTIONS}`);
  }
  const seen = new Map();
  qs.forEach((q, i) => {
    for (const e of validateQuestion(q)) errors.push(`Q${i + 1}: ${e}`);
    const key = normText(q?.text);
    if (key && seen.has(key)) errors.push(`Q${i + 1}: дубль текста с Q${seen.get(key) + 1}`);
    else if (key) seen.set(key, i);
  });
  return { errors, warnings };
}

/** CLI: файл — пакет или массив пакетов. */
function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error('Использование: node src/validate_questions.mjs <package.json …>');
    process.exit(2);
  }
  let bad = 0;
  for (const file of files) {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const packages = Array.isArray(data) ? data : [data];
    for (const pkg of packages) {
      const { errors, warnings } = validatePackage(pkg);
      const name = String(pkg?.team ?? '?');
      for (const w of warnings) console.log(`⚠️  ${name}: ${w}`);
      for (const e of errors) console.log(`❌ ${name}: ${e}`);
      if (errors.length > 0) bad += 1;
      else console.log(`✅ ${name}: ${pkg.questions.length} вопрос(ов) — ок`);
    }
  }
  process.exit(bad > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
