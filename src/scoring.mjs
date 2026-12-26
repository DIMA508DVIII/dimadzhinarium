// ===================================================================
//  scoring.mjs — начисление очков в «Димаджинариуме» (заготовка M0).
//
//  В игре 6 команд. На вопрос автора отвечают 5 остальных команд.
//  k — сколько из пяти ответили ВЕРНО:
//     k = 5 или k = 0 → очков не получает никто (слишком легко / слишком сложно);
//     1 ≤ k ≤ 4       → каждая верная команда получает (5 − k), автор — k.
//  Инвариант при 1 ≤ k ≤ 4: очки верной команды + очки автора = 5.
// ===================================================================

export const TEAMS = 6;
export const ANSWERING = TEAMS - 1; // 5 команд отвечают на чужой вопрос

/**
 * Очки за один вопрос по числу верных ответов k (0…answering).
 * @returns {{correctCount:number, perCorrectTeam:number, author:number, total:number}}
 */
export function scoreQuestion(k, answering = ANSWERING) {
  if (!Number.isInteger(k) || k < 0 || k > answering) {
    throw new RangeError(`k должно быть целым 0…${answering}, получено ${k}`);
  }
  if (k === 0 || k === answering) {
    return { correctCount: k, perCorrectTeam: 0, author: 0, total: 0 };
  }
  const perCorrectTeam = answering - k;
  return {
    correctCount: k,
    perCorrectTeam,
    author: k,
    total: k * perCorrectTeam + k,
  };
}

/** Вся таблица начисления — для документов и проверок. */
export function scoringTable(answering = ANSWERING) {
  return Array.from({ length: answering + 1 }, (_, k) => ({
    k,
    ...scoreQuestion(k, answering),
  }));
}

/**
 * Кому сколько начислить за вопрос.
 * Автор не может отвечать на свой вопрос; верных команд ровно k.
 * При k=0 или k=answering возвращает [] — очки не начисляются никому.
 * @returns {Array<{teamId:*, role:'player'|'author', points:number}>}
 */
export function awardQuestion(
  k,
  { authorTeamId, correctTeamIds = [], answering = ANSWERING } = {}
) {
  if (authorTeamId === undefined || authorTeamId === null) {
    throw new TypeError('awardQuestion: нужен authorTeamId');
  }
  if (!Array.isArray(correctTeamIds)) {
    throw new TypeError('awardQuestion: correctTeamIds должен быть массивом');
  }
  if (correctTeamIds.length !== k) {
    throw new RangeError(
      `awardQuestion: correctTeamIds.length=${correctTeamIds.length}, а k=${k}`
    );
  }
  if (new Set(correctTeamIds).size !== correctTeamIds.length) {
    throw new RangeError('awardQuestion: команда дважды среди верных');
  }
  if (correctTeamIds.some((id) => id === authorTeamId)) {
    throw new RangeError('awardQuestion: автор не может отвечать на свой вопрос');
  }
  const { perCorrectTeam, author } = scoreQuestion(k, answering);
  if (k === 0 || k === answering) return [];
  const awards = correctTeamIds.map((teamId) => ({
    teamId,
    role: 'player',
    points: perCorrectTeam,
  }));
  awards.push({ teamId: authorTeamId, role: 'author', points: author });
  return awards;
}
