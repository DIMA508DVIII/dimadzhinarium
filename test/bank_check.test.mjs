import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  difficultyLabel,
  estimateDifficulty,
  findBankDuplicates,
  loadBank,
  normKey,
} from '../src/bank_check.mjs';
import { validatePackage } from '../src/validate_questions.mjs';

const BANK_ROWS = [
  {
    text: 'Этот город стоит на реке Преголе и был основан в 1255 году. Назовите город.',
    answer: 'Калининград',
    packageId: 'KRUG_SET',
  },
  { text: 'Первопечатник на Руси. Назовите фамилию.', answer: 'Фёдоров', packageId: 'BINGO_TG' },
];

function makeBank(rows) {
  const dir = mkdtempSync(join(tmpdir(), 'dim-bank-'));
  const path = join(dir, 'bank.db');
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE question_bank (question_key TEXT PRIMARY KEY, question_text TEXT, answer TEXT,
       package_id TEXT, accepted_answers TEXT, rejected_answers TEXT, needs_media INTEGER)`
  );
  const ins = db.prepare(
    `INSERT INTO question_bank (question_key, question_text, answer, package_id, accepted_answers,
       rejected_answers, needs_media) VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  rows.forEach((r, i) =>
    ins.run(
      `K${i}`,
      r.text,
      r.answer,
      r.packageId ?? 'BANK',
      r.acceptedAnswers ?? null,
      r.rejectedAnswers ?? null,
      r.needsMedia ?? 0
    )
  );
  db.close();
  return { dir, path };
}

test('банк: loadBank отсутствует/загружается, точный и похожий дубль', () => {
  const missing = loadBank('/nope/bank.db');
  assert.equal(missing.available, false);
  assert.deepEqual(findBankDuplicates('любой текст', missing), []);

  const { dir, path } = makeBank(BANK_ROWS);
  try {
    const bank = loadBank(path);
    assert.equal(bank.available, true);
    assert.equal(bank.count, 2);
    // точный дубль (другой регистр/пунктуация/пробелы)
    const exact = findBankDuplicates(
      'ЭТОТ ГОРОД стоит на реке Преголе и был основан в 1255 году — назовите город',
      bank
    );
    assert.equal(exact.length, 1);
    assert.equal(exact[0].type, 'exact');
    assert.equal(exact[0].entry.answer, 'Калининград');
    assert.equal(exact[0].entry.packageId, 'KRUG_SET');
    // похожий: вопрос чуть изменён/расширен → вложенность/Жаккар
    const near = findBankDuplicates(
      'Этот город стоит на реке Преголе и был основан в 1255 году, как его название?',
      bank
    );
    assert.equal(near.length, 1);
    assert.equal(near[0].type, 'near');
    assert.ok(near[0].similarity >= 0.8, String(near[0].similarity));
    // уникальный вопрос — совпадений нет
    assert.deepEqual(findBankDuplicates('Кто написал роман в стихах «Евгений Онегин»?', bank), []);
    // normKey: регистр, ё→е, пунктуация
    assert.equal(normKey('  Ёлка,  и  «стол»! '), 'елка и стол');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('сложность: эвристика — короткий простой ниже длинного с раздаткой и заменами', () => {
  const simple = { text: 'Назовите столицу Франции.', answer: 'Париж' };
  const tricky = {
    text:
      'Внимание на экран! Раздаточный материал: ' +
      'длинный текст вопроса с подробностями '.repeat(14) +
      'В вопросе есть замена: ИКС отвечает за перестановку букв. Назовите имя.',
    answer: 'Александр Сергеевич Пушкин',
    accepted_answers: 'Пушкин; Александр Пушкин; Пушкин Александр',
  };
  const s = estimateDifficulty(simple);
  const t = estimateDifficulty(tricky);
  assert.ok(s.score < 2.6, `simple ${s.score}`);
  assert.equal(s.label, 'лёгкий');
  assert.ok(t.score > 4.0, `tricky ${t.score}`);
  assert.ok(t.reasons.length >= 2);
  assert.ok(t.score >= s.score);
  assert.equal(difficultyLabel(2.5), 'лёгкий');
  assert.equal(difficultyLabel(3.2), 'средний');
  assert.equal(difficultyLabel(3.9), 'сложный');
  assert.equal(difficultyLabel(4.5), 'очень сложный');
  // медиа-признак тоже поднимает оценку
  const withMedia = estimateDifficulty({ text: tricky.text.replace('Внимание на экран! ', ''), answer: 'X' });
  assert.ok(withMedia.score >= 4.0);
});

test('validatePackage: дубли против банка и оценка сложности пакета', () => {
  const { dir, path } = makeBank(BANK_ROWS);
  try {
    const bank = loadBank(path);
    const qs = Array.from({ length: 6 }, (_, i) => ({
      text: `Уникальный вопрос номер ${i + 1} про разные вещи: назовите ответ под номером ${i + 1}.`,
      answer: `Ответ-${i + 1}`,
    }));
    qs[1] = { ...BANK_ROWS[0] }; // точный дубль
    qs[2] = { ...qs[2], text: 'Первопечатник на Руси. Назовите его фамилию, пожалуйста.' }; // похож
    const res = validatePackage({ team: 'Команда', questions: qs }, { bank });
    assert.deepEqual(res.errors, []);
    assert.equal(res.duplicates.length, 2);
    assert.equal(res.duplicates[0].index, 2);
    assert.equal(res.duplicates[0].type, 'exact');
    assert.ok(res.warnings.some((w) => /Q2: точный дубль вопроса из банка/.test(w)));
    assert.ok(res.warnings.some((w) => /Q3: похож на вопрос банка/.test(w)));
    assert.ok(res.difficulty && res.difficulty.average >= 1 && res.difficulty.average <= 5);
    assert.equal(res.difficulty.questions.length, 6);
    // без банка — дубли не проверяются
    const noBank = validatePackage({ team: 'Команда', questions: qs });
    assert.equal(noBank.duplicates.length, 0);
    assert.ok(!noBank.warnings.some((w) => /дубль/.test(w) || /похож на вопрос банка/.test(w)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validatePackage: предупреждения о слишком лёгком/сложном пакете', () => {
  const easy = Array.from({ length: 6 }, (_, i) => ({
    text: `Назовите число ${i + 1}.`,
    answer: 'да',
  }));
  const resEasy = validatePackage({ team: 'Команда', questions: easy });
  assert.deepEqual(resEasy.errors, []);
  assert.ok(resEasy.difficulty.average < 2.6, String(resEasy.difficulty.average));
  assert.ok(resEasy.warnings.some((w) => /пакет простой/.test(w)), resEasy.warnings.join('; '));

  const hard = Array.from({ length: 6 }, (_, i) => ({
    text:
      'Внимание на экран! Раздаточный материал: ' +
      'очень длинный текст с подробностями '.repeat(14) +
      ` Вопрос ${i + 1}: расшифруйте анаграмму и назовите слово.`,
    answer: 'Александр Сергеевич Пушкин',
    accepted_answers: 'Пушкин; Александр Пушкин; Пушкин Александр',
  }));
  const resHard = validatePackage({ team: 'Команда', questions: hard });
  assert.deepEqual(resHard.errors, []);
  assert.ok(resHard.difficulty.average >= 4.2, String(resHard.difficulty.average));
  assert.ok(resHard.warnings.some((w) => /пакет сложный/.test(w)), resHard.warnings.join('; '));
  assert.ok(resHard.warnings.some((w) => /очень сложный/.test(w)));
});
