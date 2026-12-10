# dsh-tokenplan-plugin

Подписка Tokenplan как провайдер моделей в DeepSeek Harness (dsh).

Плагин не поднимает второй процесс, не проксирует трафик и не хранит секреты:
он заполняет строку `llm-pi-ai`, которую `dsh-base` монтирует пустой, и после
установки в выборе модели появляется провайдер **tokenplan** с моделью
`deepseek-flash`. Ключ берётся из credential-сервиса DSH по ссылке
`TOKENPLAN_API_KEY` и в конфигурации не хранится.

## Установка

Пока пакет не опубликован в npm, ставится прямо из публичного репозитория:

```sh
dsh plugin --profile web add github:stgmt/dsh-tokenplan-plugin
```

После публикации в npm та же установка короче: `dsh plugin --profile web add dsh-tokenplan-plugin`.

Затем один раз войдите командой `/tokenplan-login` в чате DSH: плагин откроет страницу подтверждения Tokenplan, вы подтвердите код устройства в браузере, и ключ сохранится в credential-сервис сам. Либо впишите существующий ключ вручную:

```sh
dsh credentials set TOKENPLAN_API_KEY <key>
```

Перезапустите `dsh` и выберите модель провайдера Tokenplan (каталог подтянется у шлюза).

## Обновление

Штатный механизм DSH: та же команда `add` с тем же источником обновляет пакет до последнего релиза на месте:

```sh
dsh plugin --profile web add github:stgmt/dsh-tokenplan-plugin
```

Если стоит версия старее 0.5.0 (пакет назывался `tokenplan-dsh`), сначала удалите её: `dsh plugin --profile web remove tokenplan-dsh`, затем выполните команду выше. Ключ в credential-сервисе при обновлении не трогается.

## Хост

По умолчанию маршрут смотрит на `https://tokenplan.aipomogator.ru/v1`. Другой
хост (стенд, локальная репетиция) задаётся своим профилем или `--patch`-слоем,
а не правкой кода:

```yaml
- id: llm-pi-ai
  config:
    providers:
      tokenplan:
        baseURL: https://<staging-host>/v1
```

Второго хоста в репозитории нет — это проверяет CI.

## Совместимость

- DSH `>=0.2.0-rc.5 <0.3` (проверено на 0.2.2-rc.5).
- Зависит от строки `llm-pi-ai` в `dsh-base`; если DSH переименует строку,
  плагин перестанет применяться — см. [docs/CONTRACTS.md](docs/CONTRACTS.md).

## Ограничения

- Без ключа запрос не уходит: поток завершается `MISSING_CREDENTIAL`.
- Каталог моделей читается у шлюза (`GET /v1/models`) при старте и по таймеру; сверка — в `docs/VERIFY.md`.
- Панель расхода, вход по коду устройства и диагностика — следующие версии
  (задачи спеки `dsh-integration`).

## Безопасность

Ключи не попадают в репозиторий, Issues и логи. Порядок сообщения об
уязвимости — [SECURITY.md](SECURITY.md).

## Лицензия

MIT, см. [LICENSE](LICENSE). Сторонние модули — в [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).



