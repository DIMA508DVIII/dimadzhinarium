# Димаджинариум

Онлайн-игра в духе ЧГК: **от 3 до 7 команд, каждая до игры присылает по 6 вопросов**,
ведущий зачитывает по вопросу от каждой команды (6 раундов, в раунде — вопрос №r от i-й команды на
i-м слоте), на вопрос отвечают `N−1` команд. Очки: при `k` верных из `N−1` (1 ≤ k ≤ N−2) каждая
верная команда получает `(N−1) − k`, автор — `k`; при `k = 0` и `k = N−1` очков не получает никто.
Есть режим «хардкор» (автор получает столько же, сколько верная команда). Игра — онлайн через
веб-клиент: страница команды (JSON-пакет или DOCX с картинками-раздатками), админка ведущего и экран зала.
На одном сервере можно вести **несколько комнат** (параллельные игры), добавлять **ботовые команды**,
а состояние страниц обновляется в реальном времени по **SSE**.

Полные правила и требования к вопросам — [`RULES.md`](RULES.md).

## Статус: играбельная версия

Сервер без внешних зависимостей (`node:http` + `node:sqlite`), клиент и админка — встроенные HTML.
Что уже есть и проверено:

| Файл | Что это |
|---|---|
| `RULES.md` | правила: ход игры, таблица очков, требования к вопросам, зачёт LQUIZ |
| `schema.sql` | SQLite: `rooms` (код комнаты, свой `admin_token`), `teams` (+game_id, token, position, is_bot; UNIQUE(game_id, name)), `games` (id = код комнаты; team_count 3..7, scoring_mode, phase, question_time_ms, reveal_ms, deadline_at_ms, paused_at_ms, pause_remaining_ms), `games_archive` (+game_id), `packages`, `questions` (accepted/rejected, finalized_at, media_file/media_mime/media_kind), `submissions` (+is_pass — ПАС), `score_events`, `v_team_totals` |
| `src/scoring.mjs` | `scoreQuestion`, `scoreQuestionForTeams`, `awardQuestion`, `answeringFor` (3…7 команд; `normal` / `hardcore`) |
| `src/answer_clean.mjs` | зачёт «как в LQUIZ»: `normalizeAnswer`, `answerVariants`, `splitAnswerSections`, `zachetFromAnswer`, `isAcceptedAnswer` |
| `src/validate_questions.mjs` | валидатор пакета команды (запрещённые формулировки, «или», ≤6 вопросов, дубли, `acceptedOf`); вызывает `bank_check` |
| `src/bank_check.mjs` | дубли против банка LQUIZ (точные / похожие: шинглы, Жаккар, вложенность) и эвристика сложности 1…5 |
| `src/docx_parse.mjs` | разбор DOCX (порт из движка LQUIZ, без зависимостей) |
| `src/db.mjs` | открытие SQLite (`node:sqlite`) + применение `schema.sql` + миграции (включая пересборку `teams` под комнаты) |
| `src/game.mjs` | логика: комнаты (`ensureRoom`, `createRoom`, `listRooms`; у всех функций параметр `room`, по умолчанию `main`), лобби (`joinTeam`), пакеты (`submitPackage`), настройки (`updateSettings`), старт (`startGame`), ответы, `finalizeQuestion` (→ фаза `reveal`), `advanceAfterReveal`, `processDue` (таймер), пауза (`pauseQuestion`/`resumeQuestion`), новая игра (`newGame`, архив `games_archive`), `teamState`/`adminState`/`publicState`, лидерборд, картинки-раздатки (DOCX/JSON → media-каталог), `submitAnswer(…, {pass})`, боты (`addBotTeams`, `removeBotTeam`) |
| `src/server.mjs` | HTTP-сервер: `/` и `/r/<код>` — команда, `/admin?room=…` — админка, `/screen?room=…` — экран зала, `/media/<файл>` — картинки, `/api/*`, SSE `/api/*/events`, комнаты (`/api/rooms`), боты (`/api/admin/bots`) |
| `src/client.html`, `src/admin.html`, `src/screen.html` | страницы команды, ведущего и экран для зала (проектор) |
| `android/app/` | Android-клиент команды (WebView вокруг `/r/<комната>?team=…`): адрес сервера, комната, название команды |
| `android/host/` | Android-хост: сервер на телефоне (встроенный Node.js, исходники `src/` + `schema.sql`; банк не входит — ботов нет) |
| `android/host/build_runtime.sh` | сборка runtime хоста: Termux Node → `jniLibs`, исходники сервера → `assets/server` (генерируется, в git не идёт) |
| `android/README.md` | Android-приложения: устройство, сборка (`gradle :app:assembleRelease`, `:host:assembleRelease`), использование |
| `tools/simulate_game.mjs` | тест-прогон ботами по банку вопросов LQUIZ (`--bank`) |
| `tools/smoke_server.mjs` | смоук сервера на реальных вопросах BINGO_TG (6 команд × 6, `--bank`) |
| `data/questions.sample.json` | пример пакета (exact / зачёт по фамилии / пара / «Зачёт:» в answer) |
| `data/questions_BINGO_TG.json` | запас вопросов для новых команд: 212 вопросов пакета BINGO_TG из банка LQUIZ (163 КБ, без медиа) |
| `src/stock.mjs` | импорт запаса в `stock_questions` и выдача 6 вопросов новым командам при входе |
| `test/*.test.mjs` | 72 теста `node:test` (scoring, answer_clean, валидатор + банк/сложность, симуляция, game core + таймер/пауза/новая игра/медиа/ПАС, комнаты, боты, HTTP-сервер + комнаты/боты/SSE, HTML-скрипты, миграция БД) |

Нужен Node.js >= 22.5 (`node:sqlite`); внешних npm-зависимостей нет — `npm install` не требуется.

```bash
npm test                   # node --test test/*.test.mjs — 72 теста
npm run validate           # валидатор на data/questions.sample.json → ✅
npm run server             # сервер: http://127.0.0.1:3010/ и /admin?token=…
npm run smoke:server -- --bank /путь/к/hermes_chgk.db   # смоук BINGO_TG × 6 через HTTP (нужен банк LQUIZ)
```

## Решения по открытым вопросам (согласовано)

1. **Формат игры** — онлайн через веб-клиент (как LQUIZ: страница команды, админка ведущего, экран зала; состояние приходит по SSE, опрос — запасной вариант).
2. **Бот** — офлайн-валидатор присланных вопросов; дополнительно в игру можно добавлять ботовые команды (пакет бота — 6 вопросов банка LQUIZ).
3. **Зачёт** — как в LQUIZ (`answer` + `accepted_answers`/`rejected_answers`, нормализация LQUIZ).
4. **Порядок вопросов** — в раунде r слот i = вопрос №r команды с позицией i (1-й от первой, 2-й от второй…).
5. **Режим «хардкор»** — дополнительно к обычному: автор получает столько же, сколько верная команда
   (`answering − k`); `k = 0` и `k = answering` — никому. Выбирается на игру (`games.scoring_mode`).

## Сервер: лобби, пакеты, игра (`src/server.mjs`)

Без внешних зависимостей: `node:http` + `node:sqlite`.

```bash
npm run server                       # node src/server.mjs [dbPath] [port]; по умолчанию ./dimadzhinarium.db и :3010
ADMIN_TOKEN=... PORT=3010 node src/server.mjs
# env: QUESTION_TIME_MS (по умолчанию 60000), REVEAL_MS (8000), ADMIN_TOKEN, HOST, DIM_DB,
#      DIM_MEDIA_DIR (каталог картинок-раздаток; по умолчанию <папка БД>/media),
#      DIM_BANK_DB (банк LQUIZ: дубли, сложность, пакеты ботов; по умолчанию ../improved/hermes_chgk.db),
#      DIM_STOCK_FILE (запас вопросов; по умолчанию data/questions_BINGO_TG.json), DIM_STOCK=0 (не выдавать запас)
```

- **Команда**: открывает `http://<host>:<port>/` (комната `main`) или `http://<host>:<port>/r/<код>`
  → вводит название → вставляет JSON пакета в поле или импортирует `.docx`
  (разбор как в LQUIZ: `Вопрос N.` / `Ответ:` / `Зачёт:` / `Комментарий:`).
  Параметр `?team=Имя` в адресе предзаполняет название команды на форме входа
  (ссылки из чата/QR и Android-клиент).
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
- **Экран зала `/screen`** — страница для проектора: раунд/номер вопроса, крупный таймер,
  текст вопроса (автоподгонка шрифта), правильный ответ и комментарий в фазе показа,
  «верно ответили k из N−1», лидерборд; в лобби — список команд и пакетов. Данные —
  `GET /api/public/state` (ответ скрыт до фиксации вопроса).
- **Пауза**: ведущий может поставить вопрос на паузу (`POST /api/admin/pause`) — таймер
  замирает (остаток в `pause_remaining_ms`), ответы не принимаются; `POST /api/admin/resume`
  продолжает с остатка. Пауза сохраняется при перезапуске сервера.
- **Новая игра**: `POST /api/admin/new-game` — завершённая партия уходит в `games_archive`
  (лидерборд, команды, вопросы), команды/пакеты/ответы/очки очищаются, лобби готово к
  новой игре; в лобби кнопка просто сбрасывает команды. Архив (последние 20) виден в админке.
- **Картинки-раздатки**: из DOCX (`word/media`) и из JSON (`"image": "data:image/png;base64,…"`
  либо `image_base64` + `image_mime`) сохраняются в media-каталог (`DIM_MEDIA_DIR`, по умолчанию
  `<папка БД>/media`) под именем `q_<sha1>.png` и отдаются по `GET /media/<файл>`; показываются
  команде, ведущему и на экране зала. Одна картинка на вопрос; png/jpeg/gif/webp/bmp/tiff,
  до 5 МБ. Если каталог не задан или формат не поддерживается — предупреждение в пакете.
- **ПАС**: кнопка «ПАС» в клиенте (`POST /api/team/answer { pass: true }`) — команда явно
  отказывается; в админке видно «ПАС», в зачёте неверно; передумать и отправить ответ можно
  до конца времени.
- **JSON-пакет**: `{ "team": "…", "questions": [ { "text", "answer", "accepted_answers", "rejected_answers", "commentary", "image": "data:image/png;base64,…" } ] }`
  (или просто массив вопросов). Хвост «Зачёт: …» в `answer` разбирается как в LQUIZ и сохраняется
  в `accepted_answers`.
- **Комнаты (несколько игр)**: `POST /api/rooms` (только мастер-токен `ADMIN_TOKEN`) `{ title?, code? }`
  → `{ room: { id, title, adminToken }, links }`; код — 4 символа (`a-z0-9`) или заданный. У комнаты
  свой `admin_token` (подходит и мастер-токен). Всё в комнате изолировано: команды (одинаковые имена
  в разных комнатах можно), вопросы, очки, архив, настройки. Адрес: команда — `/r/<код>`, админка —
  `/admin?room=<код>&token=<токен>`, экран — `/screen?room=<код>`; у API — параметр `?room=<код>`
  (по умолчанию `main`). `GET /api/rooms` (admin) — список комнат: мастер видит все, токен комнаты —
  только свою; в админке — карточка «Комната» со списком комнат и кнопкой «Создать комнату».
- **Ботовые команды**: в лобби админка → кнопка «+ Бот» (`POST /api/admin/bots { count? }`): создаётся
  команда с `is_bot=1`, её пакет — 6 случайных вопросов банка LQUIZ (без медиа, проходящих валидатор,
  без повторов в комнате; нужен банк — `DIM_BANK_DB`/`../improved/hermes_chgk.db`, иначе 409).
  Боты — авторы вопросов и отвечающие команды, но сами ответы не отправляют (0 очков как игроки);
  убрать можно последнего бота — `POST /api/admin/bots/remove { teamId }` (пока лобби).
  В таблицах/лидерборде боты помечены «бот» / 🤖.
- **Реалтайм (SSE)**: `GET /api/team/events?token=…`, `GET /api/admin/events?room=…&token=…`,
  `GET /api/public/events?room=…` — `text/event-stream`; сервер сам присылает состояние
  (`data: { ok: true, … }` — тот же формат, что `/state`) при каждом изменении и раз в секунду
  для синхронизации таймера; фоновая тикалка (200 мс) доводит таймеры во всех играющих комнатах.
  Клиент, админка и экран зала слушают `EventSource`, а `GET …/state` опрашивают только как запасной
  вариант (если поток недоступен дольше 3 с).
- **API** (JSON): `POST /api/join?room=…`, `GET /api/team/state` (в `game`: `phase`, `timeLeftMs`,
  `revealLeftMs`, `questionTimeMs`, `revealMs`, `question.mediaUrl`), `POST /api/team/package`,
  `POST /api/team/answer` (`{ answer }` или `{ pass: true }` — ПАС; заголовок `X-Team-Token`);
  `GET /api/admin/state` (`canFinalize`, `canNext`, `room`, `rooms`), `POST /api/admin/start`,
  `POST /api/admin/finalize` (`{ overrides: { teamId: true|false } }` → ответ содержит `phase: 'reveal'`,
  `revealMs`, `revealEndsAtMs`), `POST /api/admin/next` (досрочно закончить показ ответа),
  `POST /api/admin/pause` / `POST /api/admin/resume` (пауза вопроса и продолжение),
  `POST /api/admin/new-game` (финиш в архив + сброс лобби),
  `POST /api/admin/settings` (`{ scoringMode, questionTimeMs, revealMs }`, до старта),
  `POST /api/admin/bots` / `POST /api/admin/bots/remove`, `GET/POST /api/rooms`,
  `GET /api/public/state` (статус, таймеры, вопрос/ответ в reveal, лидерборд — для `/screen`),
  `GET /media/<файл>` (картинка-раздатка), `GET /api/health` (`rooms`, `sse`).

Смоук на реальных вопросах BINGO_TG (6 команд × 6, через HTTP):

```bash
npm run smoke:server                 # node tools/smoke_server.mjs [--packages BINGO_TG] [--seed 7]
# → 36 вопросов, k 1..4, статус finished, сумма очков сходится (270 == 270)
```

## Запас вопросов BINGO_TG: пакет новым командам при входе

Чтобы играть без подготовки пакетов, в репозитории лежит `data/questions_BINGO_TG.json` —
212 вопросов пакета BINGO_TG из банка LQUIZ (текст, ответ, `accepted_answers` у 59, комментарий,
автор, ссылка; медиа в пакете нет). При старте сервер импортирует его в таблицу `stock_questions`
(пакет заменяется целиком; вопросы с ошибками `validateQuestion` — 3 с «или» в ответе/зачёте — и
вопросы, ссылающиеся на отсутствующую картинку, — 33 с «Раздаточный материал»/`[файл.png]`/
«Перед вами картина…» — отбрасываются).

- **При входе команды** (`POST /api/join`) сервер сам выдаёт ей пакет: 6 случайных вопросов из
  `stock_questions` без пересечений с вопросами, уже лежащими в комнате (вопросы других команд и
  ботов), и отправляет их как обычный JSON-пакет (`meta.source = "stock:BINGO_TG"`, в ответе
  `/api/join` — `stockPackage: { source, questionsCount }`; если запаса нет/не хватило —
  `stockPackage: null`, команда присылает свой пакет как раньше).
- **Клиент**: в ответе `/api/team/state` у пакета есть `source` и `json` (сырой JSON); поле
  «JSON пакета» предзаполняется красиво отформатированным JSON (пока команда его не правила),
  в статусе — «… · из запаса BINGO_TG (можно заменить своим: вставьте JSON и нажмите
  «Отправить JSON»)». Своя отправка перезаписывает выданный пакет (`source` становится `null`).
- **Админка**: в колонке «Пакет» у выданных команд — пометка `BINGO_TG`; сложность/предупреждения
  считаются как обычно (дубли против банка для выданных не проверяются — `bank: null`).
- **Запас в БД**: `GET /api/health` → `stock: { package, count }`; лог при старте —
  `Запас вопросов: BINGO_TG — 176 (пропущено: 3 не прошли проверку, 33 с картинкой-раздаткой) …`.
  Сейчас в запасе **176** вопросов (средняя сложность 3.25: 138 «средний», 34 «сложный», 3 «лёгкий», 1 «очень сложный»); на комнату нужно максимум 7 × 6 = 42 → хватает с запасом.
- **Отключить/заменить**: `DIM_STOCK=0` (или `off`) — вход не выдаёт пакет; `DIM_STOCK_FILE=<файл>` —
  свой файл вида `{ "package": "…", "questions": [ { "text", "answer", "accepted_answers",
  "commentary", "key" } ] }`; `createApp({ stockFile: null })` — то же в коде/тестах.
- В Android-хосте запас входит в APK (`assets/server/data/questions_BINGO_TG.json`) — игра идёт
  «из коробки» без банка LQUIZ (банк нужен только ботам и проверке дублей).

## Android (APK): клиент и хост

Как в LQUIZ, два приложения в `android/` (исходники в репозитории, собранные APK — нет):

- **Клиент команды** (`com.dimadzhinarium.mobile`, `android/app`): WebView вокруг
  страницы команды. Поля «Адрес сервера», «Комната» (по умолчанию `main`), «Название
  команды» → открывает `/r/<комната>?team=<команда>`; есть «Открыть в браузере» и
  «Вставить ссылку из буфера» (разбирает `/r/<код>?team=…` и `?room=`). Без внешних
  зависимостей; собранный `app-release.apk` — 18.8 КБ.
- **Хост на телефоне** (`com.dimadzhinarium.host`, `android/host`): запускает сервер
  «Димаджинариума» прямо на Android — встроенный Node.js (Termux `nodejs-lts 24.24.0`
  arm64, `libdimnode.so` + его `.so` в `jniLibs`), исходники `src/` + `schema.sql` в
  `assets/server`; `DIM_DB=<filesDir>/host/dimadzhinarium.db`, `DIM_MEDIA_DIR=…/media`,
  `PORT` (3010), `ADMIN_TOKEN` (генерируется на телефоне). Банк LQUIZ в APK **не
  входит**, поэтому ботовые команды отвечают 409 — играют люди (3…7 команд заходят
  по Wi-Fi/hotspot на `http://IP:3010/` со своих телефонов/браузеров). В приложении:
  запуск/остановка (foreground-сервис с wake-lock), адреса для игроков, лог, кнопки
  «Админка ведущего», «Экран зала», «Страница команды» — открываются внутри
  приложения (`WebActivity`), чтобы хост оставался foreground (OnePlus/OxygenOS
  морозит фоновые процессы). Собранный `host-release.apk` — 34.3 МБ.
- Сборка: `bash android/host/build_runtime.sh` (нужны `patchelf`, `curl`, `dpkg-deb`),
  затем `JAVA_HOME=… ANDROID_HOME=… gradle :app:assembleRelease :host:assembleRelease`
  (JDK 21 с `jlink`, Android SDK 34, Gradle 8.7 / AGP 8.5.2); `release` подписан
  debug-ключом (sideload). Подробности и инструкция по игре — `android/README.md`.
- **Хост 1.1** (`versionCode 2`, `host-release.apk`): в APK добавлен запас
  `assets/server/data/questions_BINGO_TG.json` — новые команды получают пакет из BINGO_TG
  автоматически (без банка LQUIZ; ботовые команды по-прежнему 409).
- Проверено без телефона (устройство не подключено): `BUILD SUCCESSFUL`; badging
  (`package`, `minSdk 24`, `targetSdk 34`, `native-code: arm64-v8a` у хоста), подпись
  v2 `Verifies`; в APK хоста — 13 файлов `assets/server` и 10 `.so`; распакованные
  ассеты хоста запущены на Node: `/api/health` ок, вход 3 команд и пакеты, `POST
  /api/admin/start` → `playing`, `/`, `/admin`, `/screen`, `/r/main` — 200,
  `GET /api/public/events` — `text/event-stream` + `data:`, боты — 409
  «банк LQUIZ не найден».

## Валидатор: дубли против банка и сложность

`node src/validate_questions.mjs [--bank <файл> | --no-bank] data/questions.sample.json` (или `npm run validate`).

- **Дубли против банка LQUIZ** — если банк доступен (`DIM_BANK_DB` или `../improved/hermes_chgk.db`;
  в standalone-репозитории файла нет → проверка пропускается): точное совпадение текста (регистр,
  ё→е, пунктуация) и похожие вопросы (шинглы слов: Жаккар ≥ 0.8 или вложенность ≥ 0.85) →
  предупреждения `Q2: точный дубль вопроса из банка…` / `Q3: похож на вопрос банка…`.
- **Сложность 1…5** (эвристика, без модели): база 3.2 + длина текста, раздатка/медиа,
  дуплет/блиц/«вопрос от…», замены/анаграммы, ИКС/ОН, латиница, число вариантов зачёта, длина
  ответа; подписи: лёгкий / средний / сложный / очень сложный. В админке — колонка «Сложность»
  и число дублей, в клиенте — «сложность ≈ X/5»; предупреждения: «пакет простой» (< 2.6),
  «пакет сложный» (≥ 4.2), отдельные очень лёгкие/сложные вопросы.
- В сервере валидатор работает при приёме пакета (`POST /api/team/package` → `warnings`,
  `difficulty`, `duplicates`); банк грузится один раз при старте (`DIM_BANK_DB`).

## Что пока не реализовано

- LLM/RAG-проверка однозначности вопросов и сложности моделью — сейчас эвристика сложности
  и проверка дублей против банка (`src/bank_check.mjs`), без вызова модели.
- В Android-хосте нет банка LQUIZ (APK ~34 МБ, банк не входит) → ботовые команды
  в нём недоступны; на настольном сервере всё как раньше (`DIM_BANK_DB`).
- Боты не отвечают сами (только авторские вопросы из банка); авто-ответы бота в игре — не сделаны.
- Транспорт — SSE (не WebSocket); этого достаточно для состояния в реальном времени.

## Тест-прогон ботами (`tools/simulate_game.mjs`)

Инструмент работает с **банком вопросов LQUIZ** — это отдельный SQLite-файл (представление
`v_bank_playable`), в репозиторий игры он не входит; путь задаётся `--bank <файл>`
(по умолчанию ищется `../improved/hermes_chgk.db`, если проект лежит внутри LQUIZ).
Без банка работают `npm test`, `npm run validate` и `npm run server`.

6 ботов, каждый берёт 6 вопросов из своей колоды банка (по умолчанию
`***, ***, BINGO_TG, ***, ***, ***`;
`--packages` задаёт список), играют 6 раундов по правилу «в раунде r слот i — вопрос №r
команды i»; на вопрос отвечают остальные 5 ботов; очки — `normal` и `hardcore` сразу,
зачёт — `isAcceptedAnswer`. Медиа-вопросы (картинки/ссылки/`needs_media=1`) и вопросы,
не прошедшие `validateQuestion`, в тест не попадают.

```bash
npm run sim -- --bank /путь/к/hermes_chgk.db   # синтетические ответчики (p=0.5), мгновенно
node tools/simulate_game.mjs --answerer llm --model qwen38-2b \
  --base-url http://127.0.0.1:18082/v1    # LLM выбирает вариант из 4 (верный + 3 дистрактора)
node tools/simulate_game.mjs --answerer llm-free --model qwen38-2b \
  --base-url http://127.0.0.1:18082/v1    # LLM отвечает свободно, без вариантов; ответ — зачётом LQUIZ
node tools/simulate_game.mjs --answerer llm --facts /путь/facts_for_bank.json
node tools/simulate_game.mjs --packages ***,***,BINGO_TG,***,***,*** --db /tmp/dim.db
```

Результаты свободного ответа (`llm-free`, те же 36 вопросов): qwen38-2b — 135 ответов / 45 ПАС,
k=0 на всех 36 (0 очков всем); с фактами — k0:32, k5:4; ornith9 (GPU) — 105 ответов / 75 ПАС,
k=0 на всех 36; с фактами — k0:32, k5:4. На Basalt (Qwen4-35B-A3B STQ 2.750bpw, 12 ГБ, GPU):
143 ответа / 37 ПАС, 24.2 с (134 мс), k=0 на всех 36; с фактами — 174 ответа / 6 ПАС, 32.1 с,
k0:26, k4:1, k5:9 (лидер — ***, 4 normal / 1 hardcore). Вывод: без вариантов даже
35B-модель вопросы ЧГК не тянет — выбор из 4 вариантов (или каскад с фактами) даёт основную опору.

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

## Связь с LQUIZ

Проект вырос из LQUIZ (движок квиза, Android-приложения, бот/RAG), но здесь —
самостоятельная игра без внешних зависимостей: зачёт и правила те же, код свой.
От LQUIZ напрямую нужен только банк вопросов для тест-прогонов и смоука
(`tools/simulate_game.mjs`, `tools/smoke_server.mjs`), проверки дублей и пакетов ботов
(`DIM_BANK_DB`): SQLite-файл с `v_bank_playable`, путь — `--bank <файл>` / `DIM_BANK_DB`.
