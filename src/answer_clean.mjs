// ===================================================================
//  answer_clean.mjs — зачёт «как в LQUIZ»: порт answer_clean.ts из движка LQUIZ
//  (нормализация ответа, варианты со скобками, разбор «Зачёт: …»,
//  сравнение isAcceptedAnswer). Держать в синхроне с LQUIZ-версией.
// ===================================================================

const HTML_ENTITIES = [
  [/&#x27;|&#39;|&apos;/gi, "'"],
  [/&quot;|&#34;/gi, '"'],
  [/&nbsp;/gi, ' '],
  [/&lt;/gi, '<'],
  [/&gt;/gi, '>'],
  [/&amp;/gi, '&'],
];

function decodeEntities(value) {
  let out = String(value ?? '');
  for (const [re, repl] of HTML_ENTITIES) out = out.replace(re, repl);
  return out;
}

const TRAILING_PUNCT = /[\s.!?…*]+$/;

/** Нормализованная форма ответа для сравнения: регистр, ё→е, кавычки, сущности, пробелы, «Ответ: », хвостовая пунктуация. */
export function normalizeAnswer(value) {
  let text = decodeEntities(value)
    .normalize('NFC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»„“”"'`´]/g, '')
    .replace(/[–—−]/g, '-')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  text = text.replace(/^(?:ответ|answer)\s*[:\-]\s*/i, '');
  text = text.replace(TRAILING_PUNCT, '');
  return text.replace(/\s+/g, ' ').trim();
}

/** Варианты написания ответа: квадратные скобки — необязательная часть («[Владимир Яковлевич] Ворошилов»). */
export function answerVariants(raw) {
  const text = decodeEntities(raw);
  const out = new Set();
  const add = (v) => {
    if (v) out.add(v);
  };
  add(normalizeAnswer(text));
  if (/\[[^\]]*\]/.test(text)) {
    add(normalizeAnswer(text.replace(/\[[^\]]*\]/g, ' ')));
    add(normalizeAnswer(text.replace(/[\[\]]/g, ' ')));
  }
  return [...out];
}

/** Разбить сырой список по разделителю (сущности декодируются ДО сплита). */
export function rawAnswerParts(raw, sep) {
  return decodeEntities(raw)
    .split(sep)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

/** Отделить хвосты «Зачёт: …» и «Комментарий: …» от основного ответа. */
export function splitAnswerSections(raw) {
  const text = decodeEntities(raw).normalize('NFC');
  const zMatch = /(?<![а-яёa-z])зач[её]т\s*:/i.exec(text);
  const cMatch = /(?<![а-яёa-z])комментари[йя]\s*:/i.exec(text);
  const positions = [zMatch?.index, cMatch?.index].filter((n) => typeof n === 'number');
  const cutAt = positions.length ? Math.min(...positions) : text.length;

  let zachet = null;
  if (zMatch && zMatch.index === cutAt) {
    const rest = text.slice(zMatch.index + zMatch[0].length);
    const nextComment = /(?<![а-яёa-z])комментари[йя]\s*:/i.exec(rest);
    zachet = nextComment ? rest.slice(0, nextComment.index) : rest;
  }
  return { main: text.slice(0, cutAt), zachet };
}

/** Чистка ответа для хранения (не для сравнения): markdown-экранирование, пробелы, хвостовые «***» и точка. */
export function cleanStoredAnswer(raw) {
  return decodeEntities(raw)
    .replace(/\\u00a0/g, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/\\([_*`#\[\]()~>+])/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .trim()
    .replace(/[\s*]+$/g, '')
    .replace(/\.+$/g, '')
    .replace(/[\s*]+$/g, '')
    .replace(/^[:\-\s]+/, '')
    .trim();
}

/** «Зачёт: психотерапевт, психиатр.» → «психотерапевт; психиатр» (формат accepted_answers). */
export function parseZachetList(rawTail) {
  if (!rawTail) return null;
  const items = rawTail
    .split(/[,;\n]+/)
    .map((t) => cleanStoredAnswer(t))
    .filter((t) => t.length > 0 && !/^(точный ответ|по смыслу)$/i.test(t));
  const unique = [...new Set(items)];
  return unique.length ? unique.join('; ') : null;
}

/** Зачёт из текста ответа («… Зачёт: …»). */
export function zachetFromAnswer(raw) {
  return parseZachetList(splitAnswerSections(raw).zachet);
}

/** Только основной ответ, без хвостов «Зачёт:»/«Комментарий:» и точки. */
export function mainAnswerFrom(raw) {
  return cleanStoredAnswer(splitAnswerSections(raw).main);
}

/** Разбор на принимаемые/отклоняемые варианты (как splitAcceptedAnswers в LQUIZ). */
export function splitAcceptedAnswers(correctAnswerId, acceptedAnswers, rejectedAnswers) {
  const normalize = (value) => normalizeAnswer(value);
  const split = (raw, sep) => rawAnswerParts(raw, sep).map(normalize).filter((t) => t.length > 0);
  return {
    accepted: [
      ...split(correctAnswerId, /[,;]/),
      ...split(acceptedAnswers, /[,;]/),
    ],
    rejected: split(rejectedAnswers, /[;,\n]/),
  };
}

/** Зачёт «как в LQUIZ»: точное совпадение нормализованных вариантов, rejected — стоп. */
export function isAcceptedAnswer(teamAnswer, correctAnswerId, acceptedAnswers, rejectedAnswers) {
  const submitted = normalizeAnswer(teamAnswer);
  if (!submitted) return false;

  const rejected = rawAnswerParts(rejectedAnswers, /[;,\n]/).map(normalizeAnswer);
  if (rejected.includes(submitted)) return false;

  const variants = new Set();
  for (const part of rawAnswerParts(correctAnswerId, /[,;]/)) {
    for (const v of answerVariants(part)) variants.add(v);
  }
  for (const part of rawAnswerParts(acceptedAnswers, /[,;]/)) {
    for (const v of answerVariants(part)) variants.add(v);
  }
  variants.delete('');
  return variants.has(submitted);
}
