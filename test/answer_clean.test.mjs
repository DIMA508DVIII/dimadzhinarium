import test from 'node:test';
import assert from 'node:assert/strict';
import {
  answerVariants,
  isAcceptedAnswer,
  mainAnswerFrom,
  normalizeAnswer,
  parseZachetList,
  splitAnswerSections,
  zachetFromAnswer,
} from '../src/answer_clean.mjs';

test('normalizeAnswer: регистр, ё→е, кавычки, пробелы, «Ответ: », хвостовая пунктуация', () => {
  assert.equal(normalizeAnswer('  Ответ: Бульдозерная выставка.  '), 'бульдозерная выставка');
  assert.equal(normalizeAnswer('«Лысая певица»'), 'лысая певица');
  assert.equal(normalizeAnswer('Ещё\u00a0раз'), 'еще раз');
  assert.equal(normalizeAnswer('&quot;Кукушка&quot;'), 'кукушка');
  assert.equal(normalizeAnswer('From .yu to .me'), 'from .yu to .me');
});

test('answerVariants: скобки — необязательная часть', () => {
  const v = answerVariants('[Владимир Яковлевич] Ворошилов');
  assert.ok(v.includes('ворошилов'));
  assert.ok(v.includes('владимир яковлевич ворошилов'));
});

test('splitAnswerSections / zachetFromAnswer / mainAnswerFrom', () => {
  const raw = 'Иван Фёдоров. Зачёт: Фёдоров, Иван Федоров';
  const { main, zachet } = splitAnswerSections(raw);
  assert.equal(main.trim(), 'Иван Фёдоров.');
  assert.equal((zachet ?? '').trim(), 'Фёдоров, Иван Федоров');
  assert.equal(zachetFromAnswer(raw), 'Фёдоров; Иван Федоров');
  assert.equal(mainAnswerFrom(raw), 'Иван Фёдоров');
  assert.equal(parseZachetList('психотерапевт, психиатр'), 'психотерапевт; психиатр');
});

test('isAcceptedAnswer: зачёт по фамилии и точный ответ', () => {
  assert.equal(isAcceptedAnswer('Пушкин', 'Пушкин', 'Пушкин; Александр Сергеевич Пушкин', null), true);
  assert.equal(isAcceptedAnswer('александр сергеевич пушкин', 'Пушкин', 'Пушкин; Александр Сергеевич Пушкин', null), true);
  assert.equal(isAcceptedAnswer('Лермонтов', 'Пушкин', 'Пушкин; Александр Сергеевич Пушкин', null), false);
});

test('isAcceptedAnswer: rejected перекрывает зачёт', () => {
  assert.equal(isAcceptedAnswer('Пушкин', 'Пушкин', null, 'Пушкин'), false);
});

test('isAcceptedAnswer: пара «альфа/бета» — оба порядка из зачёта', () => {
  const acc = 'X и Y; Y и X';
  assert.equal(isAcceptedAnswer('X и Y', 'X и Y', acc, null), true);
  assert.equal(isAcceptedAnswer('Y и X', 'X и Y', acc, null), true);
  assert.equal(isAcceptedAnswer('X и Z', 'X и Y', acc, null), false);
});
