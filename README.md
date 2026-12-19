# DSH Agent Intercom

Плагин-бандл DeepSeek Harness к локальному брокеру Agent Intercom v4. `npm test` проверяет очередь, корреляцию и транспорт на временном Unix-сокете без вызовов модели. Установленный из tarball плагин проверен 19.12.2026 в изолированном временном `DSH_HOME` на Pi 1.10.0 и TUI DSH 0.2.2-rc.1 с GLM 5.3 Flash: `dsh_intercom_ask` из DSH вернул точный `PI-INSTALLED-1`, а запрос Pi к DSH завершился связанным `DSH-INSTALLED-1`.

## Что уже существует

- [Sqhao-O/dsh-intercom](https://github.com/Sqhao-O/dsh-intercom) и [xz-dev/dsh-intercom](https://github.com/xz-dev/dsh-intercom) — порты pi-intercom для обмена DSH ↔ DSH. `xz-dev` явно не подключается к брокеру Pi; `Sqhao-O` также использует отдельный брокер, а проверенная версия не установилась на DSH 0.2.2-rc.1.
- [kumiiwaka/dsh-intercom](https://github.com/kumiiwaka/dsh-intercom), [deepseekhui/dsh-intercom](https://github.com/deepseekhui/dsh-intercom) и [dsh-cross-workspace](https://github.com/dream-office/dsh-cross-workspace) — обмен внутри DSH; ни один не документирует подключение к Agent Intercom v4.
- [EvenLRs/dsh-messaging](https://github.com/EvenLRs/dsh-messaging) — шлюз DSH для мессенджеров, а не адаптер Agent Intercom. [npm `dsh-intercom`](https://www.npmjs.com/package/dsh-intercom) на 0.0.2 — зарезервированное имя, не реализация.
- В [списке адаптеров upstream](https://github.com/ctliz/agent-intercom-core#readme) есть Pi, Claude Code, Codex и OpenCode, но нет DSH. Повторный поиск GitHub и npm на 19.12.2026 не нашёл готового DSH-адаптера этой семьи; это не доказывает, что его нигде нет.

## Установка в профиль DSH

Нужны DSH 0.2.2-rc.1 под Node 24.22.2 и `pnpm` в `PATH`. Пакет объявляет `dsh.bundle.patch`; при установке DSH добавляет его бандл в `dsh.profile.bundles` выбранного профиля. Модули `@deepseek-ai/dsh-llm` и `@deepseek-ai/dsh-tools` указаны как optional peers и подставляются штатным runtime resolution DSH при старте профиля — пути к глобальной установке DSH не зашиты.

Установка плагина в профиль:

```bash
PATH="$HOME/.nvm/versions/node/v24.22.2/bin:$PATH" \
dsh plugin --profile tui add --ignore-scripts dsh-agent-intercom
```

Если профиль ещё не создан, сначала установи в него TUI (пример для отдельного временного `DSH_HOME`):

```bash
PATH="$HOME/.nvm/versions/node/v24.22.2/bin:$PATH" \
DSH_HOME=/tmp/dsh-agent-intercom-home \
dsh plugin --profile tui add --ignore-scripts @deepseek-harness-tui/dsh-tui@0.19.0
```

Для установки из локально собранного tarball (`npm pack` в каталоге пакета) вместо имени пакета указывается путь к `.tgz`. Пакет не содержит lifecycle-скриптов; установка в DSH идёт с `--ignore-scripts`, что совместимо с установочной защитой npm 12. Установка в основной профиль меняет дерево зависимостей профиля (`pnpm` может пересчитать пакеты TUI); для первой проверки лучше использовать отдельный `DSH_HOME`.

## Настройка

Нужен работающий локальный брокер v4. В Pi вызови `intercom_status({})` и скопируй точный `Session ID`. Параметры задаются в `cordis.patch.yml` профиля (или в `~/.dsh/cordis.patch.yml`, если он используется) записью по id:

```yaml
- id: dsh-agent-intercom
  config:
    allowedPeers:
      - <точный Session ID Pi>
    name: local-ai-dsh-intercom
    scopeId: local-ai-intercom
    socket: /абсолютный/путь/к/broker.sock  # необязательно
```

Эквивалентные переменные окружения (используются, только если ключ не задан в `config`): `DSH_INTERCOM_ALLOWED_PEERS` — ID через запятую, `DSH_INTERCOM_NAME` (по умолчанию `dsh-intercom`), `AGENT_INTERCOM_SCOPE_ID`, `DSH_INTERCOM_SOCKET`. Без списка доверенных ID плагин отказывается запускаться. Если `DSH_INTERCOM_SOCKET` не задан, используется `PI_CODING_AGENT_DIR/intercom/broker.sock` либо `~/.pi/agent/intercom/broker.sock`.

Область должна совпадать с Pi. Запусти TUI этого профиля (для проверки из изолированного `DSH_HOME`):

```bash
PATH="$HOME/.nvm/versions/node/v24.22.2/bin:$PATH" \
DSH_HOME=/tmp/dsh-agent-intercom-home \
dsh tui
```

Плагин не запускает и не перезапускает брокер и не меняет профиль. Убедись, что DSH показывает «Intercom: подключён» (на стартовом экране toast может смениться подсказками Tips; регистрацию можно проверить из Pi через `intercom_list`). В Pi найди сессию `name` через `intercom_list` и отправь `intercom_ask`: «Вызови `dsh_intercom_reply` с текстом `DSH-INSTALLED-1`. Не выполняй других действий». Для обратной проверки в DSH вызови `dsh_intercom_list`, затем `dsh_intercom_ask` к точному ID Pi, попросив Pi вызвать `intercom_reply` с `PI-INSTALLED-1`. Для busy-проверки отправь запрос из Pi, пока в DSH идёт ручной ход; входящий должен быть принят в очередь и запуститься после ручного хода. Не удлиняй тест за TTL действующего брокера.

## Ограничения

- Добавляй в `allowedPeers` только сессии, которым доверяешь посылать задания в контекст DSH с его обычными правами и инструментами. Allowlist — фильтр по ID на доверенном локальном брокере, не изоляция от процессов того же пользователя. TCP и удалённые отправители не поддерживаются. Плагин работает в процессе DSH и выполняет код с его правами.
- ACK означает принятие в очередь в памяти, не завершение хода и не сохранение на диск. Очередь рассчитана на 16 записей, включая активную. Нет переподключения или автоматической повторной отправки. Отмена убирает ожидающий запрос, но не прерывает уже запущенный ход DSH.
- Входящая реплика привязывается к одному корневому агенту, его сессии и номеру хода. Успешный ответ отправляется только явным `dsh_intercom_reply`; адаптер не пересылает финальный текст или историю. При связанной ошибке отправляется короткое сообщение без сырых данных провайдера. Текст входящего может сохраняться в обычном журнале сессии DSH.
- Исходящий `dsh_intercom_ask` ждёт 30 секунд и затем запрашивает отмену. Входящий `replyTo` действует только до истечения срока у брокера (45 секунд по умолчанию в проверяемой сборке); обычным сообщением просроченный ответ не подменяется.
- `transport.mjs` не импортирует внутренний Pi-клиент. Версия v4 проверяется при регистрации; `@ctliz/agent-intercom-core@0.2.0` экспортирует параметры и семантику v4, но не сокетный клиент. Пакет поддерживает только DSH 0.2.2-rc.1 (диапазон `engines.dsh`); смена версии DSH требует проверки.

## Лицензия

MIT — см. [LICENSE](./LICENSE).
