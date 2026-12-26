// ===================================================================
//  validate_questions.mjs — проверка пакета вопросов команды
//  «Димаджинариума» (заготовка M0).
//
//  Требования к вопросу (от ведущего):
//    • форма ответа задана: exact (точный ответ) | surname (зачёт по
//      фамилии) | pair (конструкция «альфа X / бета Y»);
//    • нежелательно: «ответьте максимально точно, что произошло»,
//      «все синонимичные ответы» и т. п. — форма не задана;
//    • у команды до 6 вопросов, без дублей текста.
//
//  CLI: node src/validate_questions.mjs data/questions.sample.json
//  Печатает ошибки/предупреждения, код выхода 1 при ошибках.
// ===================================================================

import { readFileSync } from 'node:fs';

export const ANSWER_TYPES = ['exact', 'surname', 'pair'];
export const MAX_QUESTIONS = 6;
export const MIN_TEXT_LEN = 15;

// Формулировки, которые запрещают «расплывчатую» форму ответа.
const BANNED_PATTERNS = [
  { re: /максимально\s+точно/i, why: '«ответьте максимально точно» — форма ответа не задана' },
  { re: /синонимичн/i, why: '«все синонимичные ответы» — форма ответа не задана' },
  { re: /все\s+синоним/i, why: '«все синонимы» — форма ответа не задана' },
  { re: /любые\s+(синоним|вариант|формулировк)/i, why: 'зачёт надо перечислить явно' },
];

/** Нормализация текста для сравнения дублей. */
export function normText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Проверка одного вопроса; возвращает массив сообщений об ошибках. */
export function validateQuestion(q) {
  const errors = [];
  if (!q || typeof q !== 'object') return ['вопрос не объект'];
  const text = String(q.text ?? '').trim();
  const answer = String(q.answer ?? '').trim();
  const type = q.answer_type;

  if (text.length < MIN_TEXT_LEN) {
    errors.push(`текст вопроса короче ${MIN_TEXT_LEN} символов`);
  }
  if (!answer) errors.push('пустой answer');
  if (!ANSWER_TYPES.includes(type)) {
    errors.push(`answer_type должен быть одним из: ${ANSWER_TYPES.join(', ')}`);
  }
  for (const { re, why } of BANNED_PATTERNS) {
    if (re.test(text) || re.test(answer)) errors.push(why);
  }

  const acceptedGiven = q.accepted !== undefined;
  if (acceptedGiven && !Array.isArray(q.accepted)) {
    errors.push('accepted должен быть массивом строк');
  }
  const accepted = Array.isArray(q.accepted)
    ? q.accepted.map((x) => String(x).trim()).filter(Boolean)
    : [];

  if (type === 'surname') {
    if (accepted.length === 0) {
      errors.push('answer_type=surname требует accepted — варианты зачёта по фамилии');
    }
    for (const v of accepted) {
      if (v.split(/\s+/).length > 3) {
        errors.push(`зачёт по фамилии слишком длинный: «${v}»`);
      }
      if (/\bили\b|,/i.test(v)) {
        errors.push(`зачёт по фамилии — одна строка без «или» и запятых: «${v}»`);
      }
    }
  }

  if (type === 'pair') {
    if (accepted.length < 2) {
      errors.push('answer_type=pair требует accepted ≥ 2 (порядки «альфа/бета» или явные пары)');
    }
  }

  if (type === 'exact' && accepted.length > 0) {
    if (!accepted.some((v) => normText(v) === normText(answer))) {
      errors.push('accepted для exact не содержит сам answer');
    }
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

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
