import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acceptedOf,
  validatePackage,
  validateQuestion,
} from '../src/validate_questions.mjs';

const goodExact = {
  text: 'Этот город стоит на реке Преголе и был основан в 1255 году. Назовите город.',
  answer: 'Калининград.',
  commentary: 'До 1946 года — Кёнигсберг.',
};
const goodSurname = {
  text: 'Кто написал роман в стихах «Евгений Онегин»?',
  answer: 'Пушкин',
  accepted_answers: 'Пушкин; Александр Сергеевич Пушкин',
};
const goodPair = {
  text: 'В этом словосочетании первое слово начинается на «альфа», второе — на «бета». Назовите его.',
  answer: 'X и Y',
  accepted_answers: 'X и Y; Y и X',
};
const goodZachetTail = {
  text: 'Первопечатник на Руси. Назовите фамилию.',
  answer: 'Иван Фёдоров. Зачёт: Фёдоров',
};

test('корректные вопросы проходят', () => {
  for (const q of [goodExact, goodSurname, goodPair, goodZachetTail]) {
    assert.deepEqual(validateQuestion(q), [], q.answer);
  }
});

test('запрещённые формулировки ловятся', () => {
  const q1 = { ...goodExact, text: 'Ответьте максимально точно, что произошло в этом эпизоде.' };
  assert.ok(validateQuestion(q1).some((e) => e.includes('максимально точно')));
  const q2 = { ...goodExact, text: 'Назовите все синонимичные ответы, подходящие сюда.' };
  assert.ok(validateQuestion(q2).some((e) => e.includes('синонимичн')));
});

test('«или» в основном ответе — ошибка (нужен зачёт)', () => {
  const q = { ...goodExact, answer: 'Калининград или Кёнигсберг' };
  assert.ok(validateQuestion(q).some((e) => e.includes('или')));
});

test('accepted_answers неверного типа — ошибка', () => {
  const q = { ...goodSurname, accepted_answers: 42 };
  assert.ok(validateQuestion(q).some((e) => e.includes('accepted_answers')));
});

test('acceptedOf: зачёт из хвоста «Зачёт:» и из accepted_answers (как в LQUIZ)', () => {
  assert.deepEqual(acceptedOf(goodZachetTail), ['Фёдоров']);
  assert.deepEqual(acceptedOf(goodSurname), ['Пушкин', 'Александр Сергеевич Пушкин']);
  assert.deepEqual(acceptedOf(goodPair), ['X и Y', 'Y и X']);
  // массив тоже принимается
  assert.deepEqual(acceptedOf({ ...goodExact, accepted: ['Калининград', 'Кёнигсберг'] }), [
    'Калининград',
    'Кёнигсберг',
  ]);
});

test('пакет: до 6 вопросов, без дублей текста', () => {
  const qs = Array.from({ length: 7 }, (_, i) => ({
    ...goodExact,
    text: `${goodExact.text} (вариант ${i + 1})`,
  }));
  const over = validatePackage({ team: 'Команда 1', questions: qs });
  assert.ok(over.errors.some((e) => e.includes('> 6')));

  const dup = validatePackage({ team: 'Команда 1', questions: [goodExact, { ...goodExact }] });
  assert.ok(dup.errors.some((e) => e.includes('дубль текста')));

  const ok = validatePackage({ team: 'Команда 1', questions: [goodExact, goodSurname, goodPair] });
  assert.deepEqual(ok.errors, []);
  assert.ok(ok.warnings.some((w) => w.includes('< 6')));
});

test('пакет без team — ошибка', () => {
  const res = validatePackage({ questions: [goodExact] });
  assert.ok(res.errors.some((e) => e.includes('team')));
});
