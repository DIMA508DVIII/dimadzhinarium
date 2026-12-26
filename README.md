# Димаджинариум

Новый игровой проект поверх стека LQUIZ: **от 3 до 7 команд, каждая до игры присылает по 6 вопросов**,
ведущий зачитывает по вопросу от каждой команды (6 раундов, в раунде — вопрос №r от i-й команды на
i-м слоте), на вопрос отвечают `N−1` команд. Очки: при `k` верных из `N−1` (1 ≤ k ≤ N−2) каждая
верная команда получает `(N−1) − k`, автор — `k`; при `k = 0` и `k = N−1` очков не получает никто.
Игра — онлайн через веб-клиент; бот — офлайн-валидатор вопросов (и может быть добавлен в игру
ботовой командой).

Полные правила и требования к вопросам — [`RULES.md`](RULES.md).

## Статус: каркас + сервер (M0–M3)

Ветка `dimadzhinarium`. Что уже есть и проверено:

| Файл | Что это |
|---|---|
| `RULES.md` | правила: ход игры, таблица очков, требования к вопросам, зачёт LQUIZ |
| `schema.sql` | SQLite: `teams` (+token, position, is_bot), `games` (team_count 3..7, scoring_mode, phase, question_time_ms, reveal_ms, deadline_at_ms), `packages`, `questions` (accepted/rejected, finalized_at), `submissions`, `score_events`, `v_team_totals` |
| `src/scoring.mjs` | `scoreQuestion`, `scoreQuestionForTeams`, `awardQuestion`, `answeringFor` (3…7 команд; `normal` / `hardcore`) |
| `src/answer_clean.mjs` | зачёт «как в LQUIZ»: `normalizeAnswer`, `answerVariants`, `splitAnswerSections`, `zachetFromAnswer`, `isAcceptedAnswer` |
| `src/validate_questions.mjs` | валидатор пакета команды (запрещённые формулировки, «или», ≤6 вопросов, дубли, `acceptedOf`) |
| `src/docx_parse.mjs` | разбор DOCX (копия `improved/dist/docx_parse.js`, без зависимостей) |
| `src/db.mjs` | открытие SQLite (`node:sqlite`) + применение `schema.sql` |
| `src/game.mjs` | логика: лобби (`joinTeam`), пакеты (`submitPackage`), настройки (`updateSettings`), старт (`startGame`), ответы, `finalizeQuestion` (→ фаза `reveal`), `advanceAfterReveal`, `processDue` (таймер), `teamState`/`adminState`, лидерборд |
| `src/server.mjs` | HTTP-сервер: `/` — команда, `/admin` — админка, `/api/*` |
| `src/client.html`, `src/admin.html` | страницы команды и ведущего |
| `tools/simulate_game.mjs` | тест-прогон ботами по банку LQUIZ |
| `tools/smoke_server.mjs` | смоук сервера на реальных вопросах BINGO_TG (6 команд × 6) |
| `data/questions.sample.json` | пример пакета (exact / зачёт по фамилии / пара / «Зачёт:» в answer) |
| `test/*.test.mjs` | 52 теста `node:test` (scoring, answer_clean, валидатор, симуляция, game core + таймер, HTTP-сервер, HTML-скрипты, миграция БД) |

```bash
cd dimadzhinarium
npm test                   # node --test test/*.test.mjs — 52 теста
npm run validate           # валидатор на data/questions.sample.json → ✅
npm run server             # сервер: http://127.0.0.1:3010/ и /admin?token=…
npm run smoke:server       # смоук на BINGO_TG × 6 команд через HTTP
```

## Решения по открытым вопросам (согласовано)

1. **Формат игры** — онлайн через веб-клиент (как LQUIZ: страница команды, опрос состояния, админка ведущего).
2. **Бот** — офлайн-валидатор присланных вопросов; дополнительно в игру можно добавлять ботовые команды.
3. **Зачёт** — как в LQUIZ (`answer` + `accepted_answers`/`rejected_answers`, нормализация LQUIZ).
4. **Порядок вопросов** — в раунде r слот i = вопрос №r команды с позицией i (1-й от первой, 2-й от второй…).
5. **Режим «хардкор»** — дополнительно к обычному: автор получает столько же, сколько верная команда
   (`answering − k`); `k = 0` и `k = answering` — никому. Выбирается на игру (`games.scoring_mode`).

## Сервер: лобби, пакеты, игра (`src/server.mjs`)

Без внешних зависимостей: `node:http` + `node:sqlite`.

```bash
npm run server                       # node src/server.mjs [dbPath] [port]; по умолчанию ./dimadzhinarium.db и :3010
ADMIN_TOKEN=... PORT=3010 node src/server.mjs
# env: QUESTION_TIME_MS (по умолчанию 60000), REVEAL_MS (8000), ADMIN_TOKEN, HOST, DIM_DB
```

- **Команда**: открывает `http://<host>:<port>/` → вводит название → вставляет JSON пакета в поле или
  импортирует `.docx` (разбор как в LQUIZ: `Вопрос N.` / `Ответ:` / `Зачёт:` / `Комментарий:`).
  Пакет проверяется валидатором (ровно 6 вопросов, требования [`RULES.md`](RULES.md)); ошибки
  показываются списком, пакет можно переотправить до старта.
- **Админ**: `http://<host>:<port>/admin?token=<ADMIN_TOKEN>` — видит команды, статус пакетов
  (6/6) и предупреждения; кнопка **«Стартовать игру»** доступна, когда пакеты прислали 3…7 команд.
  До старта задаются режим (normal/hardcore), **время на вопрос** и **показ ответа** (сек.).
  Дальше: текущий вопрос (раунд r, слот s, №n из 6·N), ответы команд, авто-проверка зачётом
  LQUIZ + чекбоксы поправок, **«Зафиксировать вопрос»** → начисления → фаза показа ответа
  (`reveal`: правильный ответ, «верно ответили k из N−1», обратный отсчёт) → следующий вопрос
  автоматически по таймеру или кнопкой **«Дальше»**; после 6·N вопросов — `finished` и лидерборд.
- **Таймер (как в LQUIZ)**: у вопроса свой дедлайн (`deadline_at_ms = start + question_time_ms`);
  в клиенте и админке — крупный `mm:ss` и полоса прогресса (красная на последних 5 с).
  Когда время вышло, вопрос закрывается **автоматически** (серверный таймер + ленивая проверка
  `processDue` на каждом запросе; опоздавшие ответы не принимаются), идёт показ ответа
  `reveal_ms` (по умолчанию 8 с, кнопка «Дальше» у ведущего — досрочно), потом следующий вопрос.
- **JSON-пакет**: `{ "team": "…", "questions": [ { "text", "answer", "accepted_answers", "rejected_answers", "commentary" } ] }`
  (или просто массив вопросов). Хвост «Зачёт: …» в `answer` разбирается как в LQUIZ и сохраняется
  в `accepted_answers`.
- **API** (JSON): `POST /api/join`, `GET /api/team/state` (в `game`: `phase`, `timeLeftMs`,
  `revealLeftMs`, `questionTimeMs`, `revealMs`), `POST /api/team/package`, `POST /api/team/answer`
  (заголовок `X-Team-Token`); `GET /api/admin/state` (`canFinalize`, `canNext`), `POST /api/admin/start`,
  `POST /api/admin/finalize` (`{ overrides: { teamId: true|false } }` → ответ содержит `phase: 'reveal'`,
  `revealMs`, `revealEndsAtMs`), `POST /api/admin/next` (досрочно закончить показ ответа),
  `POST /api/admin/settings` (`{ scoringMode, questionTimeMs, revealMs }`, до старта),
  `GET /api/public/state`, `GET /api/health`.

Смоук на реальных вопросах BINGO_TG (6 команд × 6, через HTTP):

```bash
npm run smoke:server                 # node tools/smoke_server.mjs [--packages BINGO_TG] [--seed 7]
# → 36 вопросов, k 1..4, статус finished, сумма очков сходится (270 == 270)
```

## Что пока не реализовано

- Ботовые команды в лобби: колонка `teams.is_bot` есть, интерфейса/API добавления бота нет.
- Офлайн-валидатор ботом (формат/дубли/сложность через RAG) — есть только прогон
  `tools/simulate_game.mjs` и валидатор `src/validate_questions.mjs`.
- Перерывы/паузы и комнаты: одна игра (`games.id = 'main'`) на БД.
- Картинки и медиа в вопросах: DOCX-картинки не показываются (выдаётся предупреждение).
- Реалтайм-транспорт: клиент и админка опрашивают состояние раз в 0.5 с (без WebSocket).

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
