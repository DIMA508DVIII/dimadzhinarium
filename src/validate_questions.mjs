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
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanStoredAnswer, mainAnswerFrom, zachetFromAnswer } from './answer_clean.mjs';
import { difficultyLabel, estimateDifficulty, findBankDuplicates, loadBank } from './bank_check.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BANK_PATH = join(__dirname, '..', '..', 'improved', 'hermes_chgk.db');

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

/** Вопросы бота/валидатора: проверка пакета одной команды { team, questions: [...] }.
 *  opts.bank — загруженный банк LQUIZ (loadBank из bank_check.mjs), необязателен:
 *  если банка нет, проверка дублей пропускается, сложность считается по эвристике. */
export function validatePackage(pkg, { bank = null } = {}) {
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

  // --- сложность (эвристика 1…5; без модели) ---
  const difficultyQuestions = qs.map((q, i) => ({ index: i + 1, ...estimateDifficulty(q) }));
  const average = difficultyQuestions.length
    ? Math.round(
        (difficultyQuestions.reduce((sum, d) => sum + d.score, 0) / difficultyQuestions.length) * 10
      ) / 10
    : null;
  const difficulty =
    average == null
      ? null
      : {
          average,
          label: difficultyLabel(average),
          questions: difficultyQuestions.map((d) => ({
            index: d.index,
            score: d.score,
            label: d.label,
            reasons: d.reasons,
          })),
        };
  if (difficulty && qs.length >= 3) {
    if (average < 2.6) {
      warnings.push(
        `пакет простой: оценка сложности ${average}/5 (${difficulty.label}) — при k=N−1 очки не начисляются`
      );
    } else if (average >= 4.2) {
      warnings.push(
        `пакет сложный: оценка сложности ${average}/5 (${difficulty.label}) — риск k=0 (очков никому)`
      );
    }
    let extreme = 0;
    for (const d of difficultyQuestions) {
      if (extreme >= 2) break;
      if (d.score >= 4.6) {
        warnings.push(
          `Q${d.index}: очень сложный (${d.score}/5)${d.reasons.length ? ` — ${d.reasons.slice(0, 2).join(', ')}` : ''}`
        );
        extreme += 1;
      } else if (d.score <= 1.8) {
        warnings.push(`Q${d.index}: очень лёгкий (${d.score}/5)`);
        extreme += 1;
      }
    }
  }

  // --- дубли против банка LQUIZ (если банк передан и загружен) ---
  const duplicates = [];
  if (bank && bank.available) {
    qs.forEach((q, i) => {
      const found = findBankDuplicates(q?.text, bank);
      const f = found[0];
      if (!f) return;
      duplicates.push({
        index: i + 1,
        type: f.type,
        similarity: f.similarity,
        packageId: f.entry.packageId,
        text: f.entry.text.slice(0, 120),
        answer: f.entry.answer,
      });
      const pkg = f.entry.packageId ? ` (${f.entry.packageId})` : '';
      if (f.type === 'exact') {
        warnings.push(
          `Q${i + 1}: точный дубль вопроса из банка LQUIZ${pkg}${f.entry.answer ? `, ответ «${f.entry.answer}»` : ''}`
        );
      } else {
        warnings.push(
          `Q${i + 1}: похож на вопрос банка${pkg} (сходство ${f.similarity}): «${f.entry.text.slice(0, 80)}…»`
        );
      }
    });
  }
  return { errors, warnings, difficulty, duplicates };
}

/** CLI: файл — пакет или массив пакетов; --bank <файл> | --no-bank, DIM_BANK_DB. */
function main() {
  const argv = process.argv.slice(2);
  let bankPath = process.env.DIM_BANK_DB || DEFAULT_BANK_PATH;
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--bank') {
      bankPath = argv[i + 1] || null;
      i += 1;
      continue;
    }
    if (a.startsWith('--bank=')) {
      bankPath = a.slice('--bank='.length);
      continue;
    }
    if (a === '--no-bank') {
      bankPath = null;
      continue;
    }
    files.push(a);
  }
  if (files.length === 0) {
    console.error(
      'Использование: node src/validate_questions.mjs [--bank <файл> | --no-bank] <package.json …>'
    );
    process.exit(2);
  }
  const bank = loadBank(bankPath);
  console.log(
    bank.available
      ? `банк LQUIZ: ${bank.count} вопросов (${bank.path})`
      : `банк LQUIZ: не найден${bankPath ? ` (${bankPath})` : ''} — дубли не проверяются`
  );
  let bad = 0;
  for (const file of files) {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const packages = Array.isArray(data) ? data : [data];
    for (const pkg of packages) {
      const { errors, warnings, difficulty, duplicates } = validatePackage(pkg, { bank });
      const name = String(pkg?.team ?? '?');
      for (const w of warnings) console.log(`⚠️  ${name}: ${w}`);
      for (const e of errors) console.log(`❌ ${name}: ${e}`);
      if (difficulty) {
        console.log(
          `ℹ️  ${name}: сложность ≈ ${difficulty.average}/5 (${difficulty.label})` +
            (duplicates?.length ? ` · совпадений с банком: ${duplicates.length}` : '')
        );
      }
      if (errors.length > 0) bad += 1;
      else console.log(`✅ ${name}: ${pkg.questions.length} вопрос(ов) — ок`);
    }
  }
  process.exit(bad > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
