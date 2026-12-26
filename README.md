# Димаджинариум

Новый игровой проект поверх стека LQUIZ: **от 3 до 7 команд, каждая до игры присылает по 6 вопросов**,
ведущий зачитывает по вопросу от каждой команды (6 раундов, в раунде — вопрос №r от i-й команды на
i-м слоте), на вопрос отвечают `N−1` команд. Очки: при `k` верных из `N−1` (1 ≤ k ≤ N−2) каждая
верная команда получает `(N−1) − k`, автор — `k`; при `k = 0` и `k = N−1` очков не получает никто.
Игра — онлайн через веб-клиент; бот — офлайн-валидатор вопросов (и может быть добавлен в игру
ботовой командой).

Полные правила и требования к вопросам — [`RULES.md`](RULES.md).

## Статус: заготовка M0 (каркас)

Ветка `dimadzhinarium`, отдельный каталог — движок и бот пока не подключены.
Что уже есть и проверено:

| Файл | Что это |
|---|---|
| `RULES.md` | правила: ход игры, таблица очков, требования к вопросам, зачёт LQUIZ |
| `src/scoring.mjs` | `scoreQuestion(k, answering, mode)`, `scoreQuestionForTeams(k, teams, mode)`, `awardQuestion`, `answeringFor` (3…7 команд; режимы `normal` / `hardcore`) |
| `src/answer_clean.mjs` | зачёт «как в LQUIZ»: `normalizeAnswer`, `answerVariants`, `splitAnswerSections`, `zachetFromAnswer`, `isAcceptedAnswer` |
| `src/validate_questions.mjs` | валидатор пакета команды (запрещённые формулировки, «или», ≤6 вопросов, дубли, `acceptedOf`) |
| `schema.sql` | SQLite: `teams` (+position, is_bot), `games` (team_count 3..7), `questions` (accepted/rejected), `submissions`, `score_events`, `v_team_totals` |
| `data/questions.sample.json` | пример пакета (exact / зачёт по фамилии / пара / «Зачёт:» в answer) |
| `test/*.test.mjs` | 35 тестов `node:test` |

```bash
cd dimadzhinarium
npm test                   # node --test test/*.test.mjs — 35 тестов
npm run validate           # валидатор на data/questions.sample.json → ✅
```

## Решения по открытым вопросам (согласовано)

1. **Формат игры** — онлайн через веб-клиент (как LQUIZ: комнаты, длинный опрос, админка).
2. **Бот** — офлайн-валидатор присланных вопросов; дополнительно в игру можно добавлять ботовые команды.
3. **Зачёт** — как в LQUIZ (`answer` + `accepted_answers`/`rejected_answers`, нормализация LQUIZ).
4. **Порядок вопросов** — в раунде r слот i = вопрос №r команды с позицией i (1-й от первой, 2-й от второй…).
5. **Режим «хардкор»** — дополнительно к обычному: автор получает столько же, сколько верная команда
   (`answering − k`); `k = 0` и `k = answering` — никому. Выбирается на игру (`games.scoring_mode`).

## Тест-прогон ботами (`tools/simulate_game.mjs`)

6 ботов, каждый берёт 6 вопросов из своей колоды банка LQUIZ (по умолчанию
`BALKAN_2, BELARUS_MIRROR, BINGO_TG, KRUG_SET, MC_SET, MOROSHKA`;
`--packages` задаёт список), играют 6 раундов по правилу «в раунде r слот i — вопрос №r
команды i»; на вопрос отвечают остальные 5 ботов; очки — `normal` и `hardcore` сразу,
зачёт — `isAcceptedAnswer`. Медиа-вопросы (картинки/ссылки/`needs_media=1`) и вопросы,
не прошедшие `validateQuestion`, в тест не попадают.

```bash
npm run sim                               # синтетические ответчики (p=0.5), мгновенно
node tools/simulate_game.mjs --answerer llm --model qwen38-2b \
  --base-url http://127.0.0.1:18082/v1    # LLM выбирает вариант из 4 (верный + 3 дистрактора)
node tools/simulate_game.mjs --answerer llm-free --model qwen38-2b \
  --base-url http://127.0.0.1:18082/v1    # LLM отвечает свободно, без вариантов; ответ — зачётом LQUIZ
node tools/simulate_game.mjs --answerer llm --facts /путь/facts_for_bank.json
node tools/simulate_game.mjs --packages MOROSHKA,KRUG_SET,BINGO_TG,BALKAN_2,MC_SET,SBR_4 --db /tmp/dim.db
```

Результаты свободного ответа (`llm-free`, те же 36 вопросов): qwen38-2b — 135 ответов / 45 ПАС,
k=0 на всех 36 (0 очков всем); с фактами — k0:32, k5:4; ornith9 (GPU) — 105 ответов / 75 ПАС,
k=0 на всех 36; с фактами — k0:32, k5:4. Вывод: без вариантов малые модели (2B–9B) вопросы ЧГК
не тянут — выбор из 4 вариантов даёт им основную опору.

Одну и ту же колоду можно указать несколько раз — N команд делят её вопросы без пересечений
(имена «… #1», «… #2», …):

```bash
node tools/simulate_game.mjs \
  --packages BINGO_TG,BINGO_TG,BINGO_TG,BINGO_TG,BINGO_TG,BINGO_TG \
  --answerer llm --model qwen38-2b --base-url http://127.0.0.1:18082/v1
```

`--db <файл>` пишет партию в SQLite по `schema.sql` (games/teams/questions/submissions/score_events)
и сверяет `v_team_totals` с расчётом в памяти.

Прогон BINGO_TG ×6 (выбор из 4 вариантов, qwen38-2b CPU, 180 вызовов, 47.4 с):
k `[0:6, 1:0, 2:4, 3:5, 4:10, 5:11]`; лидер — Cool Bingo #3 (31 normal / 24 hardcore); SQLite-сверка ✅.

## План и переиспользование LQUIZ

- План: [`../.hermes/plans/2026-12-26_115600-dimadzhinarium.md`](../.hermes/plans/2026-12-26_115600-dimadzhinarium.md)
  (этапы M0→M5: импорт пакетов, движок раунда, подсчёт, бот/RAG, приёмка).
- Движок: `../improved/` (Fastify + better-sqlite3 + длинный опрос + комнаты + админка) —
  на его основе планируется онлайн-цикл «Димаджинариума».
- Бот и RAG: `../improved/scripts/bot.mjs` + `../src/` (`rag.db` 1534 факта, qwen3-embedding) —
  офлайн-оценка сложности/формата присланных вопросов и дублей.
