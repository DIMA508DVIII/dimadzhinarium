// ===================================================================
//  sim.mjs — прогон партии «Димаджинариума» без сервера: N команд по
//  `rounds` вопросов, на вопрос автора отвечают остальные N−1 команд;
//  очки считаются по scoring.mjs сразу в обоих режимах (normal/hardcore).
//
//  Ответы команд:
//    • answerFn(...) → строка ответа или null — свой сценарий (тесты);
//    • answerer='llm' + ask(question, options, facts) → {index} — LLM
//      выбирает вариант из 4 (верный + 3 дистрактора);
//    • answerer='llm-free' + askFree(question, facts) → {text} — LLM отвечает
//      свободно, без вариантов; ответ проверяется зачётом isAcceptedAnswer;
//    • answerer='synthetic' — «правильно» с вероятностью p (без модели).
//  Засчитывание ответа — isAcceptedAnswer (зачёт как в LQUIZ).
// ===================================================================
import { isAcceptedAnswer, mainAnswerFrom } from './answer_clean.mjs';
import { awardQuestion, answeringFor, MODES } from './scoring.mjs';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffleWith(rnd, arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function normText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isDistractorOk(value) {
  const text = String(value ?? '').trim();
  if (text.length < 2 || text.length > 60) return false;
  if (/[[\]«»"()!?;:]/.test(text)) return false;
  if (/\d/.test(text)) return false;
  if (text.split(/\s+/).length > 4) return false;
  if (/зачет|итого|ответ/i.test(text)) return false;
  return true;
}

function tokens(text) {
  return new Set(
    String(text)
      .toLowerCase()
      .split(/[^a-zа-яё0-9]+/u)
      .filter((t) => t.length > 1)
  );
}

function overlaps(a, b) {
  const left = tokens(a);
  for (const t of tokens(b)) if (left.has(t)) return true;
  return false;
}

/** Варианты для бота: верный ответ + до 3 дистракторов из pool, перемешаны. */
export function buildTeamOptions(question, pool, rnd) {
  const correct = mainAnswerFrom(question.answer) || String(question.answer ?? '').trim();
  const correctKey = normText(correct);
  const candidates = [];
  const seen = new Set([correctKey]);
  for (const raw of shuffleWith(rnd, pool)) {
    const text = mainAnswerFrom(raw) || String(raw ?? '').trim();
    const key = normText(text);
    if (!key || seen.has(key)) continue;
    if (!isDistractorOk(text)) continue;
    if (overlaps(text, correct)) continue;
    seen.add(key);
    candidates.push(text);
    if (candidates.length >= 3) break;
  }
  return shuffleWith(rnd, [correct, ...candidates]);
}

/**
 * Прогон партии.
 * @param {object} opts
 * @param {Array<{team:string, questions:Array<object>}>} opts.teams команды по порядку (позиция = индекс)
 * @param {number} [opts.rounds=6] вопросов от каждой команды
 * @param {number} [opts.seed=7]
 * @param {'synthetic'|'llm'|'llm-free'} [opts.answerer='synthetic']
 * @param {number} [opts.p=0.5] вероятность верного ответа для synthetic
 * @param {Function} [opts.answerFn] ({teamIndex, round, slot, question, options, rnd}) → ответ|null
 * @param {Function} [opts.ask] async (questionText, options, facts) → {index, raw, ms}
 * @param {Function} [opts.askFree] async (questionText, facts) → {text, raw, ms} — свободный ответ
 * @param {object} [opts.factsMap] {normText(вопрос): [факты]}
 * @returns {Promise<{answering:number, rows:Array, totals:object, kDist:number[]}>}
 */
export async function simulateGame(opts) {
  const {
    teams,
    rounds = 6,
    seed = 7,
    answerer = 'synthetic',
    p = 0.5,
    answerFn = null,
    ask = null,
    askFree = null,
    factsMap = null,
  } = opts;
  const n = teams.length;
  const answering = answeringFor(n);
  const rnd = mulberry32(seed);
  const totals = Object.fromEntries(MODES.map((m) => [m, Object.fromEntries(teams.map((t) => [t.team, 0]))]));
  const kDist = Array.from({ length: answering + 1 }, () => 0);
  const rows = [];

  for (let r = 0; r < rounds; r += 1) {
    for (let slot = 0; slot < n; slot += 1) {
      const authorIdx = slot;
      const author = teams[authorIdx];
      const question = author.questions[r];
      const pool = teams
        .filter((_, i) => i !== authorIdx)
        .flatMap((t) => t.questions.map((q) => q.answer));
      const correctTeamIds = [];
      const submissions = [];

      for (let ti = 0; ti < n; ti += 1) {
        if (ti === authorIdx) continue;
        const options = buildTeamOptions(question, pool, rnd);
        let answerText = null;
        let raw = '';
        if (answerFn) {
          answerText = answerFn({ teamIndex: ti, round: r, slot, question, options, rnd });
        } else if (answerer === 'llm' && ask) {
          const res = await ask(question.text, options, factsMap ? factsMap[normText(question.text)] : null);
          raw = res?.raw ?? '';
          answerText = res && Number.isInteger(res.index) && res.index >= 0 ? options[res.index] : null;
        } else if (answerer === 'llm-free' && askFree) {
          const res = await askFree(question.text, factsMap ? factsMap[normText(question.text)] : null);
          raw = res?.raw ?? '';
          answerText = res && res.text ? res.text : null;
        } else {
          const correctMain = mainAnswerFrom(question.answer) || String(question.answer ?? '').trim();
          if (rnd() < p) {
            answerText = correctMain;
          } else {
            const wrong = options.filter((o) => normText(o) !== normText(correctMain));
            answerText = wrong.length ? wrong[Math.floor(rnd() * wrong.length)] : null;
          }
        }
        const ok =
          answerText !== null &&
          answerText !== undefined &&
          isAcceptedAnswer(answerText, question.answer, question.accepted_answers, question.rejected_answers);
        submissions.push({ team: teams[ti].team, answer: answerText, correct: ok, raw });
        if (ok) correctTeamIds.push(teams[ti].team);
      }

      const k = correctTeamIds.length;
      kDist[k] += 1;
      const awards = {};
      for (const mode of MODES) {
        awards[mode] = awardQuestion(k, {
          authorTeamId: author.team,
          correctTeamIds,
          answering,
          mode,
        });
        for (const a of awards[mode]) totals[mode][a.teamId] += a.points;
      }
      rows.push({
        round: r + 1,
        slot: slot + 1,
        author: author.team,
        question: question.text,
        answer: question.answer,
        k,
        answering,
        correctTeamIds,
        awards,
        submissions,
      });
    }
  }
  return { answering, rows, totals, kDist };
}
