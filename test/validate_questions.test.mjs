import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePackage, validateQuestion } from '../src/validate_questions.mjs';

const goodExact = {
  text: 'Этот город стоит на реке Преголе и был основан в 1255 году. Назовите город.',
  answer: 'Калининград',
  answer_type: 'exact',
  accepted: ['Калининград'],
};
const goodSurname = {
  text: 'Кто написал роман в стихах «Евгений Онегин»?',
  answer: 'Пушкин',
  answer_type: 'surname',
  accepted: ['Пушкин', 'Александр Сергеевич Пушкин'],
};
const goodPair = {
  text: 'В этом словосочетании первое слово начинается на «альфа», второе — на «бета». Назовите его.',
  answer: 'Альфа — X, Бета — Y',
  answer_type: 'pair',
  accepted: ['X, Y', 'Y, X'],
};

test('корректные вопросы проходят', () => {
  for (const q of [goodExact, goodSurname, goodPair]) {
    assert.deepEqual(validateQuestion(q), [], JSON.stringify(q.answer_type));
  }
});

test('запрещённые формулировки ловятся', () => {
  const q1 = { ...goodExact, text: 'Ответьте максимально точно, что произошло в этом эпизоде.' };
  assert.ok(validateQuestion(q1).some((e) => e.includes('максимально точно')));
  const q2 = { ...goodExact, text: 'Назовите все синонимичные ответы, подходящие сюда.' };
  assert.ok(validateQuestion(q2).some((e) => e.includes('синонимичн')));
});

test('surname требует accepted', () => {
  const q = { ...goodSurname, accepted: [] };
  assert.ok(validateQuestion(q).some((e) => e.includes('accepted')));
});

test('pair требует два варианта порядка', () => {
  const q = { ...goodPair, accepted: ['X, Y'] };
  assert.ok(validateQuestion(q).some((e) => e.includes('accepted ≥ 2')));
});

test('exact с accepted без самого answer — ошибка', () => {
  const q = { ...goodExact, accepted: ['Другой город'] };
  assert.ok(validateQuestion(q).some((e) => e.includes('не содержит сам answer')));
});

test('answer_type обязателен и из списка', () => {
  const q = { text: goodExact.text, answer: 'Калининград' };
  assert.ok(validateQuestion(q).some((e) => e.includes('answer_type')));
  const q2 = { ...goodExact, answer_type: 'free' };
  assert.ok(validateQuestion(q2).some((e) => e.includes('answer_type')));
});

test('пакет: до 6 вопросов, без дублей текста', () => {
  const qs = Array.from({ length: 7 }, (_, i) => ({ ...goodExact, text: `${goodExact.text} (вариант ${i + 1})` }));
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
