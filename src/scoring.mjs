// ===================================================================
//  scoring.mjs — начисление очков в «Димаджинариуме».
//
//  В игре от 3 до 7 команд (TEAMS_MIN..TEAMS_MAX). На вопрос автора
//  отвечают все остальные команды: answering = N − 1.
//  k — сколько из answering ответили ВЕРНО:
//     k = answering или k = 0 → очков не получает никто (слишком легко / сложно);
//     1 ≤ k ≤ answering−1     → каждая верная команда получает (answering − k),
//                                автор — k.
//  Инвариант при 1 ≤ k ≤ answering−1:
//     очки верной команды + очки автора = answering.
//  Для 6 команд (answering = 5) — исходная таблица: 4/1, 3/2, 2/3, 1/4.
//
//  Режимы (mode, games.scoring_mode):
//    'normal'   — автор получает k (очки верной команды + автора = answering);
//    'hardcore' — автор получает столько же, сколько верная команда:
//                 answering − k (k=1: 4/4, k=2: 3/3, k=3: 2/2, k=4: 1/1;
//                 k=0 и k=answering — по-прежнему 0).
// ===================================================================

export const TEAMS_MIN = 3;
export const TEAMS_MAX = 7;
export const TEAMS = 6; // исходные правила — 6 команд
export const ANSWERING = TEAMS - 1; // 5 команд отвечают на чужой вопрос
export const MODES = ['normal', 'hardcore'];
export const DEFAULT_MODE = 'normal';

function assertMode(mode) {
  if (!MODES.includes(mode)) {
    throw new RangeError(`mode должен быть одним из: ${MODES.join(', ')}, получено ${mode}`);
  }
}

/** Сколько команд отвечают на вопрос при N командах в игре (N−1). */
export function answeringFor(teams) {
  if (!Number.isInteger(teams) || teams < TEAMS_MIN || teams > TEAMS_MAX) {
    throw new RangeError(`teams должно быть целым ${TEAMS_MIN}…${TEAMS_MAX}, получено ${teams}`);
  }
  return teams - 1;
}

/**
 * Очки за один вопрос по числу верных ответов k (0…answering).
 * @param {'normal'|'hardcore'} [mode='normal']
 * @returns {{correctCount:number, perCorrectTeam:number, author:number, total:number}}
 */
export function scoreQuestion(k, answering = ANSWERING, mode = DEFAULT_MODE) {
  assertMode(mode);
  if (!Number.isInteger(answering) || answering < TEAMS_MIN - 1) {
    throw new RangeError(`answering должно быть целым ≥ ${TEAMS_MIN - 1}, получено ${answering}`);
  }
  if (!Number.isInteger(k) || k < 0 || k > answering) {
    throw new RangeError(`k должно быть целым 0…${answering}, получено ${k}`);
  }
  if (k === 0 || k === answering) {
    return { correctCount: k, perCorrectTeam: 0, author: 0, total: 0 };
  }
  const perCorrectTeam = answering - k;
  const author = mode === 'hardcore' ? perCorrectTeam : k;
  return {
    correctCount: k,
    perCorrectTeam,
    author,
    total: k * perCorrectTeam + author,
  };
}

/** То же по числу команд в игре: scoreQuestionForTeams(k, teams[, mode]). */
export function scoreQuestionForTeams(k, teams, mode = DEFAULT_MODE) {
  return scoreQuestion(k, answeringFor(teams), mode);
}

/** Вся таблица начисления — для документов и проверок. */
export function scoringTable(answering = ANSWERING, mode = DEFAULT_MODE) {
  return Array.from({ length: answering + 1 }, (_, k) => ({
    k,
    ...scoreQuestion(k, answering, mode),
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
  { authorTeamId, correctTeamIds = [], answering = ANSWERING, mode = DEFAULT_MODE } = {}
) {
  assertMode(mode);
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
  const { perCorrectTeam, author } = scoreQuestion(k, answering, mode);
  if (k === 0 || k === answering) return [];
  const awards = correctTeamIds.map((teamId) => ({
    teamId,
    role: 'player',
    points: perCorrectTeam,
  }));
  awards.push({ teamId: authorTeamId, role: 'author', points: author });
  return awards;
}
