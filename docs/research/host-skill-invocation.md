# Как Codex, Claude Code и Cursor выбирают навык и что делают с полями ручного вызова

Дата проверки: 19.12.2026. Вопрос — задача #169 карты #167.

Проверялись только первоисточники: документация Claude Code (code.claude.com), документация OpenAI по навыкам и плагинам Codex, исходный код `openai/codex` на теге `rust-v0.179.0` (выпуск 17.12.2026), документация Cursor и спецификация Agent Skills (agentskills.io). Хосты не запускались и не устанавливались. Живые магазины и MCP-серверы Кита не использовались.

Пометки у утверждений:

- **[док]** — сказано в официальной документации;
- **[код]** — видно в исходном коде, в документации не сказано;
- **[молчит]** — первоисточник об этом не пишет;
- **[вывод]** — наше заключение из нескольких фактов, а не прямая цитата.

Что уже установлено и здесь не повторяется:

- формат плагина Agent Plugins и закрытая схема `plugin.json` — [`AGENT-PLUGINS-RESEARCH.md`](../AGENT-PLUGINS-RESEARCH.md);
- постоянные политики подтверждения MCP-инструментов в каждом клиенте (`permissions.allow`, `approval_mode`, `mcpAllowlist`) — [`CLIENT-APPROVAL-POLICIES-RESEARCH.md`](../CLIENT-APPROVAL-POLICIES-RESEARCH.md);
- устройство официальных навыков Яндекса и их `allowed-tools` — [`YANDEX-KIT-SKILLS-OFFICIAL-RESEARCH.md`](../YANDEX-KIT-SKILLS-OFFICIAL-RESEARCH.md).

## Cursor теперь называется Grok Build

На сайте Cursor стоит баннер «Cursor is now Grok Build». Адреса `cursor.com/docs/...` отвечают постоянным перенаправлением (308) на `docs.grok.com/build/...`. Документация навыков Cursor теперь лежит на странице [Agent skills](https://docs.grok.com/build/agents-window/skills) раздела Agents Window. Она по-прежнему называет каталоги `.cursor/skills/` и `~/.cursor/skills/`. У Grok Build два интерфейса с разными правилами:

- **Agents Window** — бывший редактор Cursor. Он читает `.cursor/skills` и `.agents/skills`.
- **Terminal UI** — читает `.grok/skills` и `~/.agents/skills`.

Ниже «Cursor» означает Agents Window. Сведения о Terminal UI помечены отдельно. Номер версии продукта документация не называет. Упомянута только версия 2.4 — для встроенного навыка `/migrate-to-skills`. Поэтому номер 3.16.17 из августовского исследования сюда не переносится. [cursor.com/changelog](https://cursor.com/changelog) · [Agent skills](https://docs.grok.com/build/agents-window/skills)

## Короткий вывод

1. **Автовыбор навыка.**
   - **Claude Code** держит в контексте имя и `description` вместе с `when_to_use`. Текст одной записи обрезается на 1 536 символах. На весь список отводится 1 % окна контекста; при переполнении первыми теряют описания редко вызываемые навыки. [док]
   - **Codex CLI** с версии 0.176.0 по умолчанию **не показывает модели описания**: в списке только имена и пути. Модель выбирает навык, когда с задачей совпадает его `name`. На список отводится 2 % окна (8 000 символов, если размер окна неизвестен). [док] Если описания включить, каждое обрезается до 1 024 символов. [код]
   - **Cursor** читает `description` «для определения релевантности». Пределы длины и бюджет не названы. [молчит]
   - Спецификация Agent Skills ограничивает `description` 1 024 символами. Самое длинное описание у нас — 887 символов.
2. **Запрет автоматического вызова.**
   - **`disable-model-invocation: true`** понимают Claude Code и Cursor. Навык вызывается только вручную, его описание в контекст не попадает. [док]
   - **`policy.allow_implicit_invocation: false`** в `agents/openai.yaml` понимает Codex. Навык убирается из списка для модели, явный `$skill` работает. [док, код]
   - **Чужое поле.** Claude Code молча игнорирует неизвестное поле. [док] Codex разбирает во фронтматтере только `name`, `description` и `metadata`, остальные поля отбрасывает без ошибки. [код] Terminal UI Grok Build: «Extra keys are ignored». [док] Agents Window об этом молчит.
   - **Чем это опасно.** Claude.ai и Skills API на неизвестный ключ фронтматтера дают жёсткую ошибку. [док]
3. **Явный вызов.**
   - **Claude Code:** `/имя` в начале сообщения запускает навык сразу. `/имя` посреди текста только разрешает модели его вызвать. Навык из плагина называется `/плагин:имя`. [док]
   - **Codex:** `$имя` в тексте или меню `/skills`. [док] Имя может содержать двоеточие, то есть `$плагин:имя`. [код]
   - **Cursor:** `/имя` в чате прикрепляет навык к одному сообщению. [док]
   - `$` в Claude Code и Cursor, `/имя` в Codex документация не описывает. [молчит]
4. **Где лежат навыки.**
   - **Claude Code** читает `.claude/skills` (проект, вверх до корня репозитория), `~/.claude/skills` и плагины, у которых имя — пространство имён. Каталог `.agents/skills` в документации не упомянут. [док, молчит]
   - **Codex** читает `.agents/skills` от текущего каталога до корня репозитория, `~/.agents/skills`, устаревший `$CODEX_HOME/skills`, `/etc/codex/skills` и плагины. Плагины Codex копирует в кэш. [док, код]
   - **Cursor** читает `.agents/skills`, `.cursor/skills`, то же в домашнем каталоге и, для совместимости, `.claude/skills` и `.codex/skills`. Каталоги обходятся рекурсивно. [док]
   - Порядок старшинства при совпадении имён у Codex и Cursor не задан. У Claude Code он такой: организация, затем личные, затем проектные. [док]
5. **`allowed-tools`.**
   - **Claude Code:** это **предодобрение**, а не ограничение. Перечисленные инструменты не спрашивают подтверждения до конца хода, остальные доступны по обычным правилам. Ограничивает другое поле — `disallowed-tools`. [док] Звёздочку в MCP-правиле допускают правила разрешений вида `mcp__<server>__*`. Что то же действует внутри `allowed-tools`, — наш вывод. [вывод] Если сервера с таким именем нет, правило ничего не разрешает. Ошибки об этом документация не обещает. [вывод, молчит]
   - **Codex** поле не разбирает. [код]
   - **Terminal UI Grok Build:** поле «не даёт и не ограничивает инструменты». [док] Agents Window о нём молчит.
   - **Спецификация:** поле экспериментальное, поддержка разная.
6. **Ссылка на файл соседнего навыка** (`../other-skill/...`) **надёжной не бывает.**
   - Спецификация велит ссылаться относительно корня навыка. О путях за его пределами она молчит. [док, молчит]
   - Claude Code копирует плагин в кэш целиком, поэтому внутри одного плагина соседние навыки на месте. Файлы выше корня плагина в кэш не попадают. [док]
   - При установке одного навыка рядом может не оказаться соседа. Ни один хост не обещает, что `../` разрешится. [вывод]
   - Надёжно только то, что лежит внутри своего каталога навыка.

## Подробности

### 1. Что читается при автоматическом выборе

**Claude Code.**

- В контекст загружается список навыков: имя и описание. Полный `SKILL.md` загружается только при вызове. [док]
- Текст `description` вместе с `when_to_use` обрезается на 1 536 символах. Предел меняется настройкой `skillListingMaxDescChars`. Если `description` нет, берётся первая непустая строка тела. [док]
- Бюджет списка — 1 % окна контекста. Его можно поднять настройкой `skillListingBudgetFraction` или переменной `SLASH_COMMAND_TOOL_CHAR_BUDGET`. Имена в списке остаются всегда. При переполнении описания выпадают, начиная с навыков, которые вызывают реже всего. Об этом пишется предупреждение в журнал `--debug`. [док]
- Если YAML фронтматтера сломан, навык загружается без метаданных: `/имя` работает, а сопоставление с описанием — нет. [док]

[Skills: frontmatter reference и Troubleshooting](https://code.claude.com/docs/en/skills)

**Codex.**

- Документация дословно: «Codex CLI 0.175.0 included each skill's name, location, and description in the model's initial list by default. Starting in 0.176.0, the default list includes only names and locations». И ещё: «By default, the model can select a skill when its `name` matches your task». Описания возвращаются настройкой `omit_skill_descriptions = false` в разделе `[features]` файла `~/.codex/config.toml`. [док]
- В коде функция `omit_skill_descriptions` помечена как стабильная и включена по умолчанию. [код, [features/src/lib.rs#L2362](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/features/src/lib.rs#L2362)]
- Бюджет — 2 % окна контекста на все имена и пути. Если окно неизвестно — 8 000 символов. Настройка `skills.max_context_tokens` поднимает его до 10 000 токенов. При переполнении Codex сначала сокращает описания, потом выбрасывает навыки с предупреждением. [док; константы в [render.rs#L23-L27](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/ext/skills/src/render.rs#L23-L27)]
- Каждое описание в списке обрезается до 1 024 символов с многоточием. [код, [render.rs#L1257](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/ext/skills/src/render.rs#L1257)]
- Разбор `SKILL.md` длину `description` не проверяет. Проверяется только непустота и длина `name` не больше 64 символов. Константа `MAX_DESCRIPTION_LEN = 1024` в `interface.rs` относится к `interface.short_description` из `agents/openai.yaml`, а не к `SKILL.md`. [код, [parser.rs](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/skills/src/parser.rs)]
- В расширенном стиле списка вместо `description` выводится `metadata.short-description` из фронтматтера, если оно задано. [код, `SkillCatalogRenderPolicy::description` в render.rs]

[Build skills](https://developers.openai.com/codex/skills) (перенаправляет на `learn.chatgpt.com/docs/build-skills`)

**Cursor.** `description` — обязательное поле, «Used by the agent to determine relevance». Без описания агент «unlikely to pick the skill on its own». Пределов длины и бюджета на странице нет. [док, молчит] [Agent skills](https://docs.grok.com/build/agents-window/skills)

**Спецификация.** На старте загружаются `name` и `description` всех навыков (около 100 токенов на навык), тело — при активации. `description` — от 1 до 1 024 символов. [Specification](https://agentskills.io/specification)

**Что это значит для нас.** [вывод] Все 11 описаний укладываются в 1 024 символа (самое длинное — 887). Русские фразы-триггеры в `description` работают в Claude Code и Cursor. В Codex по умолчанию модель их не видит, пока не откроет `SKILL.md`. Для автовыбора в Codex важнее всего имя навыка.

### 2. Поля запрета автоматического вызова и чужие поля

| Хост | `disable-model-invocation: true` | `policy.allow_implicit_invocation: false` | Неизвестное поле во фронтматтере |
| --- | --- | --- | --- |
| Claude Code | Модель не вызывает навык сама; описание не в контексте; навык не загружается в субагенты и не запускается по расписанию. Вызов модели без `/имя` в сообщении блокируется. [док] | Не описано. [молчит] | «ignores a field it doesn't recognize without reporting an error». [док] |
| Codex | Поле не разбирается. [код] | Навык скрыт из списка модели (`hidden_from_prompt`), явный `$skill` работает. [док; код [provider/host.rs#L189](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/ext/skills/src/provider/host.rs#L189)] | Структура фронтматтера знает только `name`, `description`, `metadata.short-description`; лишние ключи serde отбрасывает молча. [код, [parser.rs#L7-L14](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/skills/src/parser.rs#L7-L14)] |
| Cursor (Agents Window) | Навык подключается только при явном `/имя`. [док] | Не описано. [молчит] | Не описано. [молчит] |
| Grok Build, Terminal UI | «Slash command only; no automatic invoke». [док] | Не описано. [молчит] | «Extra keys are ignored». [док] |

Ещё три факта:

- Codex читает `agents/openai.yaml` по принципу «fail open»: ошибка в этом файле не мешает загрузить `SKILL.md`. [код, `ext/skills/src/loader/metadata.rs`]
- Читают ли Claude Code и Cursor файл `agents/openai.yaml`, их документация не говорит. [молчит]
- В Claude Code при загрузке навыка в claude.ai, Skills API или через `package_skill.py` разрешены только `name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`. На остальные ключи — ошибка «Unexpected key(s) in SKILL.md frontmatter». [док, [Skills](https://code.claude.com/docs/en/skills)]

**Вывод.** [вывод] `disable-model-invocation` во фронтматтере и `allow_implicit_invocation` в `agents/openai.yaml` можно ставить вместе: каждый хост читает своё и не ломается на чужом. Исключение — загрузка навыка в claude.ai и Skills API, где `disable-model-invocation` даст ошибку.

### 3. Явный вызов

- **Claude Code.** `/имя` в начале сообщения запускает навык. `/имя` после текста отдельным словом без знаков препинания не запускает, а разрешает модели вызвать навык в этом ответе. Аргументы подставляются в `$ARGUMENTS` и `$N`. Навык плагина — `/плагин:имя`, вложенный — `/путь:имя`. `user-invocable: false` убирает навык из меню `/`. [док, [Skills](https://code.claude.com/docs/en/skills)]
- **Codex.** «In Codex CLI or the IDE extension, run `/skills` or type `$` to mention a skill». В ChatGPT навык выбирают знаком «собака». [док] В коде имя упоминания может содержать буквы, цифры, `_`, `-` и `:`. [код, [mentions.rs#L226](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/skills/src/mentions.rs#L226)] Простое `$имя` ищет включённый навык с точно таким `name`. [код, [selection.rs#L60-L67](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/ext/skills/src/selection.rs#L60-L67)] Навыки плагина получают пространство имён: навык `search` в плагине `sample` виден как `sample:search`. [код, [loader/namespace.rs#L14-L18](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/ext/skills/src/loader/namespace.rs#L14-L18)]
- **Cursor.** `/` в чате агента и поиск по имени. Навык прикрепляется к одному сообщению. Чтобы он действовал всю сессию, его подключают как Custom Mode. [док]

**Не подтверждено:** находит ли голое `$a1-yandex-kit-setup` навык, установленный в Codex плагином. Наш `default_prompt` в `agents/openai.yaml` использует именно голое имя. Хранит ли каталог для такого навыка имя с префиксом плагина, по прочитанному коду установить не удалось. Нужна проверка на установленном Codex.

### 4. Проект, плагин и `.agents/skills`

| Хост | Проект | Пользователь | Плагин | `.agents/skills` | Совпадение имён |
| --- | --- | --- | --- | --- | --- |
| Claude Code | `.claude/skills` в текущем каталоге и выше до корня репозитория; вложенные — при работе с файлами подкаталога | `~/.claude/skills` | `<plugin>/skills`, вызов `/плагин:имя`; плагин копируется в `~/.claude/plugins/cache/...` | Не упомянут [молчит] | Организация > личные > проект; навыки плагина и вложенные загружаются оба [док] |
| Codex | `.agents/skills` от текущего каталога до корня репозитория; `.codex/skills` в проектном слое конфигурации [код] | `~/.agents/skills`; устаревший `$CODEX_HOME/skills` оставлен для совместимости [код] | `skills/` в корне плагина; установка копируется в `~/.codex/plugins/cache/$MARKETPLACE/$PLUGIN/$VERSION/` [док] | Основной путь [док] | Не сливаются, «both can appear in skill selectors» [док] |
| Cursor (Agents Window) | `.agents/skills`, `.cursor/skills`, также вложенные в подпроектах | `~/.agents/skills`, `~/.cursor/skills` | Навыки плагинов видны в Customize рядом с проектными | Читается [док] | Не описано [молчит] |

**Codex.**

- Ссылки симлинками на каталоги навыков поддерживаются. [док] В коде симлинки не разворачиваются только для системных навыков. [код, `loader/discovery.rs`]
- Устаревший путь `$CODEX_HOME/skills` — [host_roots.rs#L152](https://github.com/openai/codex/blob/8aedba0c4f5e0f52abb8e49388d9cc8b1f84ec1e/codex-rs/ext/skills/src/host_roots.rs#L152).

**Подтверждённые ограничения Cursor** (документация Grok Build, проверено 19.12.2026, номер версии продукта не указан):

- В Agents Window читаются `.claude/skills`, `.codex/skills`, `~/.claude/skills`, `~/.codex/skills`. [док]
- В Cloud Agents и удалённые SSH-сессии не копируются `~/.agents/skills` и несинхронизированные личные навыки. Синхронизируется только `~/.cursor/skills`. [док]
- На своём self-hosted worker навыки из `~/.agents/skills` не появляются в меню `/`. [док]
- Каталог `~/.agents/skills` — единственный, который читают и Agents Window, и Terminal UI. [док]
- Навыки нельзя импортировать отдельно. Из GitHub они приходят только внутри плагина через marketplace (`.cursor-plugin/marketplace.json`). [док]
- Вложенный каталог навыков действует только для файлов своего подкаталога. [док]
- По журналу изменений от 07.12.2026 многопользовательские агенты не загружают личные навыки. [док, [changelog](https://cursor.com/changelog)]

### 5. `allowed-tools`

**Claude Code.** Первоисточник: [Skills → Pre-approve tools for a skill](https://code.claude.com/docs/en/skills) и [Permissions](https://code.claude.com/docs/en/permissions).

- Это предодобрение: «Tools Claude can temporarily use without asking permission once this skill is invoked». И ещё: «Claude can still call tools that aren't listed, under your permission settings». [док]
- Ограничение задаёт отдельное поле `disallowed-tools`. [док]
- Разрешение снимается, когда пользователь отправляет следующее сообщение после хода, в котором вызван навык. [док]
- В автоматическом режиме классификатор может заблокировать Bash-команду из списка. [док]
- Если организация включила `allowManagedPermissionRulesOnly`, поле игнорируется. [док]
- У навыков, пришедших с MCP-сервера, поле игнорируется. [док]
- Поле проектного навыка применяется даже при запуске `-p` в папке, которой пользователь никогда не доверял. [док]
- **Звёздочка.** Правила разрешений допускают звёздочку только после буквального префикса `mcp__<server>__`. Сегмент сервера звёздочки не допускает: `mcp__github__get_*` работает, `mcp__*` в правиле разрешения пропускается. [док, Permissions] Страница о навыках показывает только примеры с Bash и Read. Что `allowed-tools: mcp__server__*` подчиняется тем же правилам, — наш вывод. [вывод]
- **Имя сервера из плагина.** Сервер, который даёт плагин, называется `mcp__plugin_<плагин>_<сервер>__…`. [док, Permissions] Правило с жёстко прописанным именем сервера не совпадёт, если сервер установлен под другим именем, например из плагина или с суффиксом `-global`. Тогда инструмент просто спрашивает подтверждение как обычно. [вывод]
- **Несуществующий сервер.** Сообщения об ошибке документация не описывает. [молчит] Отдельно: правило `mcp__` со скобками при загрузке настроек пропускается и показывается в диалоге неверных настроек. Это касается файлов настроек, про фронтматтер не сказано. [док]

**Codex.** Поле не разбирается: в структуре фронтматтера его нет. [код] В образцовом `quick_validate.py` навыка skill-creator оно есть в списке допустимых ключей, но это проверка формата, а не поведение хоста. [код] Постоянные подтверждения в Codex задаёт `config.toml` — см. `CLIENT-APPROVAL-POLICIES-RESEARCH.md`.

**Cursor.** Agents Window о поле не пишет. [молчит] Terminal UI Grok Build: «Does not grant or restrict tools». [док, [Skills, plugins & marketplaces](https://docs.grok.com/build/features/skills-plugins-marketplaces)]

**Спецификация.** «A space-separated string of tools that are pre-approved to run. Experimental. Support for this field may vary between agent implementations». [док]

**Поправка к прежнему исследованию.** В `YANDEX-KIT-SKILLS-OFFICIAL-RESEARCH.md` (§1.2, §2.2 п. 5) `allowed-tools` назван «реальным ограничением поверхности». В §5 п. 2 спрашивается о «двойном слое ограничений» вместе с server wildcard. По документации Claude Code поле ничего не ограничивает, а только снимает подтверждения. Двойного слоя нет. Поверх server wildcard поле ничего не добавляет.

### 6. Ссылка на файл соседнего навыка

- **Спецификация.** «When referencing other files in your skill, use relative paths from the skill root». Ссылки держать на один уровень от `SKILL.md`. О путях за пределами каталога навыка — ничего. [док, молчит]
- **Claude Code.** Для своих файлов есть `${CLAUDE_SKILL_DIR}`, для файлов проекта — `${CLAUDE_PROJECT_DIR}`. Для навыка плагина — `${CLAUDE_PLUGIN_ROOT}`. [док] Плагин из marketplace копируется в `cache/<marketplace>/<plugin>/<version>/`. Дословно: «Files outside the plugin directory aren't copied, so when a script inside a copied plugin reads a path above the plugin root, such as `../shared`, it doesn't find them». [док, [Plugins: loading](https://code.claude.com/docs/en/plugins/loading)] Симлинк внутри плагина на другое место той же marketplace разворачивается в копию. Симлинк за пределы marketplace пропускается. [док, [Host a marketplace](https://code.claude.com/docs/en/plugins/host-marketplace)]
- **Codex.** В списке навыков модель получает путь к `SKILL.md` и читает файлы сама. Относительная ссылка разрешится, если файл есть на диске рядом. [код, вывод] Плагин ставится копией в кэш. Документация требует держать пути внутри корня плагина, о чтении за его пределами молчит. [док, молчит]
- **Cursor.** Скрипты велено указывать «using relative paths from the skill root». О соседних навыках — ничего. [док, молчит]
- **Установщик.** README `skills` CLI показывает установку одного навыка флагом `--skill` в `.agents/skills/<имя>`. Это вторичный источник об установщике, а не о хосте. Что именно он кладёт на диск в каждом хосте, не проверено.

**Вывод.** [вывод] Ссылка `../a1-yandex-kit/references/merchant-communication.md` из 10 наших навыков работает, только пока каталог `a1-yandex-kit` лежит рядом. Так бывает при установке всего плагина или всех навыков в один каталог. Если установлен один навык, ссылка битая, и ни один хост не сообщит об этом заранее. Надёжный вариант — держать файл внутри каждого навыка, например копией от генератора, или встраивать правило в тело `SKILL.md`.

## Что не удалось подтвердить

- Находит ли голое `$a1-yandex-kit-setup` навык, установленный в Codex плагином (п. 3).
- Как Claude Code и Cursor обрабатывают `agents/openai.yaml`, `policy.allow_implicit_invocation` и неизвестные поля в Agents Window (п. 2).
- Принимает ли `allowed-tools` в Claude Code MCP-шаблоны так же, как правила разрешений, и предупреждает ли о несуществующем сервере (п. 5).
- Пределы длины описания и бюджет списка в Cursor, порядок при совпадении имён в Codex и Cursor (пп. 1, 4).
- Номер текущей версии Cursor (Grok Build) — в документации его нет.
- Что `npx skills add --skill` кладёт на диск в каждом хосте (п. 6).

Всё это проверяется только на установленных хостах, а их по условию задачи не запускали.

## Источники

Все открыты 19.12.2026.

- Claude Code: [Skills](https://code.claude.com/docs/en/skills) · [Permissions](https://code.claude.com/docs/en/permissions) · [Plugin manifest reference](https://code.claude.com/docs/en/plugins-reference) · [Plugins: loading](https://code.claude.com/docs/en/plugins/loading) · [Host a marketplace](https://code.claude.com/docs/en/plugins/host-marketplace)
- OpenAI Codex: [Build skills](https://developers.openai.com/codex/skills) (→ `learn.chatgpt.com/docs/build-skills`) · [Package your plugin](https://developers.openai.com/codex/plugins/build)
- Исходный код `openai/codex`, тег [`rust-v0.179.0`](https://github.com/openai/codex/tree/rust-v0.179.0):
  - [`skills/src/parser.rs`](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/skills/src/parser.rs);
  - [`skills/src/mentions.rs`](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/skills/src/mentions.rs);
  - [`ext/skills/src/render.rs`](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/ext/skills/src/render.rs);
  - [`ext/skills/src/selection.rs`](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/ext/skills/src/selection.rs);
  - [`ext/skills/src/provider/host.rs`](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/ext/skills/src/provider/host.rs);
  - [`ext/skills/src/loader/namespace.rs`](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/ext/skills/src/loader/namespace.rs);
  - [`features/src/lib.rs`](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/features/src/lib.rs);
  - [`skills/src/assets/samples/skill-creator/references/openai_yaml.md`](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/skills/src/assets/samples/skill-creator/references/openai_yaml.md);
  - [`ext/skills/src/host_roots.rs`](https://github.com/openai/codex/blob/8aedba0c4f5e0f52abb8e49388d9cc8b1f84ec1e/codex-rs/ext/skills/src/host_roots.rs) — на коммите `main` от 19.12.2026.
- Cursor / Grok Build: [Agent skills (Agents Window)](https://docs.grok.com/build/agents-window/skills) · [Skills, plugins & marketplaces (Terminal UI)](https://docs.grok.com/build/features/skills-plugins-marketplaces) · [Plugins](https://docs.grok.com/build/agents-window/plugins) · [Changelog](https://cursor.com/changelog)
- Спецификация: [Agent Skills Specification](https://agentskills.io/specification)
- Установщик (вторичный): [README `vercel-labs/skills`](https://github.com/vercel-labs/skills)
