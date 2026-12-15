# PrimeDoor: PUSH-уведомления — API и формат

Сервер отправляет уведомления только через PUSH: Web Push (CRM в браузере), APNs (iPhone), FCM (Android).
SMS и Telegram не используются, в том числе при ошибке доставки PUSH.

Базовый адрес: `https://api.primedoor.ru`. Все запросы ниже требуют заголовок
`Authorization: Bearer <JWT>` — токен из `POST /api/auth/pin` (вход по телефону и паролю из 8 цифр).

## 1. Регистрация устройства

`POST /api/push/register` — вызывать после входа и при каждом обновлении push-токена.

```json
{
  "platform": "ios",
  "push_token": "DEVICE_PUSH_TOKEN",
  "device_id": "INSTALLATION_UUID",
  "environment": "production",
  "app_id": "ru.primedoor.field"
}
```

| Поле | Обязательное | Значения |
|---|---|---|
| platform | да | `ios`, `android` |
| push_token | да | токен APNs (hex) или FCM |
| device_id | да | идентификатор установки приложения, до 200 символов |
| environment | нет, по умолчанию `production` | `sandbox`, `production` (важно для iOS) |
| app_id | нет, по умолчанию `ru.primedoor.field` | Bundle ID / package name |

Сотрудник определяется по JWT. Повторный вызов с тем же `device_id` обновляет запись, дубликат не создаётся.
Если на устройстве вошёл другой сотрудник, устройство перепривязывается к нему.

Ответ `200`: `{ "success": true, "id": "UUID_ЗАПИСИ" }`
Ошибки: `400 { "error": "platform: ios или android" }` (и аналогичные по полям), `401` — нет или недействителен токен.

## 2. Отвязка устройства

`POST /api/push/unregister` — вызывать при выходе из аккаунта, до удаления JWT.

```json
{ "device_id": "INSTALLATION_UUID" }
```

Ответ `200`: `{ "success": true }`
Ошибки: `404 { "error": "Устройство не найдено" }` — устройства нет или оно привязано к другому сотруднику; `400` — не передан `device_id`.

## 3. Web Push (без изменений)

`POST /api/push/subscribe` — `{ "subscription": { "endpoint": "...", "keys": { "p256dh": "...", "auth": "..." } } }`
`POST /api/push/unsubscribe` — `{ "endpoint": "..." }`

## 4. Проверка и журнал (только администратор)

`POST /api/admin/push-test` — `{ "user_id": "UUID_СОТРУДНИКА", "title": "необязательно", "body": "необязательно" }`

```json
{
  "sent": 1,
  "results": [
    { "channel": "web", "status": "sent", "attempts": 1, "error": null },
    { "channel": "ios", "status": "invalid", "attempts": 1, "error": "400 BadDeviceToken" }
  ],
  "channels": { "web": true, "ios": true, "android": false }
}
```

`channels` показывает, для каких каналов на сервере заданы ключи.
Статусы: `sent`, `failed`, `invalid` (токен отключён), `not_configured` (нет ключей канала), `no_devices` (у сотрудника нет устройств).
Пустой `results` — аккаунт отключён.

`GET /api/admin/push-log?limit=100&user_id=UUID` — журнал отправок и ошибок, новые сверху, хранится 90 дней.

## 5. Формат уведомления

Общий вид сообщения на сервере:

```json
{
  "title": "Новый монтаж",
  "body": "Иванов — Ходынский б-р, 4, дата: 17.12.2026",
  "data": {
    "event": "installation_assigned",
    "request_id": "UUID_ЗАЯВКИ",
    "request_number": "REQ-1842",
    "role": "installer"
  }
}
```

`role` — роль получателя. `request_id` и `request_number` есть только у событий по заявке.

**APNs** — поля `data` лежат в корне рядом с `aps`:

```json
{
  "aps": { "alert": { "title": "Новый монтаж", "body": "..." }, "sound": "default" },
  "event": "installation_assigned",
  "request_id": "UUID_ЗАЯВКИ",
  "request_number": "REQ-1842",
  "role": "installer"
}
```

**FCM (HTTP v1)** — `notification` + `data` (все значения строки), `android.priority = HIGH`:

```json
{
  "message": {
    "token": "FCM_TOKEN",
    "notification": { "title": "Новый монтаж", "body": "..." },
    "data": { "event": "installation_assigned", "request_id": "UUID_ЗАЯВКИ", "request_number": "REQ-1842", "role": "installer" },
    "android": { "priority": "HIGH" }
  }
}
```

**Web Push** — `{ "title", "body", "url", "data": { ... } }`; `url` — страница CRM, которая откроется по нажатию.

### Открытие заявки из уведомления

`GET /api/requests/{request_id}` с JWT. Сервер проверяет права на момент запроса:
администратор и менеджер видят любую заявку, партнёр — свою, замерщик — где он замерщик,
монтажник — где он в одном из четырёх мест бригады. Иначе `403 { "error": "Нет доступа" }`
(например, сотрудника сняли с заявки после отправки уведомления), `404` — заявка удалена.

## 6. События

| event | Заголовок | Получатель |
|---|---|---|
| `measurement_assigned` | Новая заявка на замер | назначенный замерщик |
| `installation_assigned` | Новый монтаж | новые монтажники (любое из 4 мест бригады) |
| `reclamation_assigned` | Новая рекламация | новые монтажники заявки-рекламации |
| `executor_removed` | Вы сняты с заявки | снятый исполнитель; при замене — предыдущий |
| `date_assigned` | Дата по заявке REQ-… | все назначенные исполнители, если дату поставил менеджер или администратор |
| `date_changed` | Дата по заявке REQ-… | все назначенные исполнители, если дату перенёс менеджер или администратор |
| `request_cancelled` | Заявка отменена | замерщик и все четыре монтажника |
| `status_changed` | Статус заявки REQ-… | партнёр заявки |
| `request_created` | Новая заявка REQ-… / Входящая заявка | администраторы и менеджеры |
| `date_assigned` / `date_changed` | Дата согласована / Дата перенесена | администраторы и менеджеры |
| `work_done` | Работа завершена | администраторы и менеджеры |
| `user_registered` | Новая регистрация | администраторы и менеджеры |
| `partner_form` | Заявка на партнёрство | администраторы и менеджеры |
| `test` | Проверка уведомлений | сотрудник, выбранный администратором |

Правила:
- за одно сохранение заявки сотрудник получает не больше одного уведомления;
- перестановка монтажников внутри бригады уведомлений не даёт;
- повторное сохранение той же даты уведомлений не даёт;
- отключённым (заблокированным) сотрудникам уведомления не отправляются;
- если у заявки на замер уже стоит дата (в том числе назначена тем же сохранением, что и замерщик), она входит в текст `measurement_assigned`;
- менеджеры и администраторы тоже получают одно уведомление за сохранение: «Работа завершена» с датой в тексте, если дата изменилась тем же сохранением;
- ошибка доставки не мешает сохранению заявки и не останавливает отправку на другие устройства и другим сотрудникам;
- временные ошибки (нет ответа, 429, 5xx) повторяются: до 4 попыток с паузами около 10, 30 и 90 секунд (плюс случайный разброс до 20%); при 429 без `Retry-After` — не раньше чем через 60 секунд; `Retry-After` соблюдается (не дольше 10 минут); тестовая отправка идёт без повторов;
- отказ службы по токену отключает только этот токен: если устройство успело зарегистрировать новый, он остаётся рабочим;
- недействительные токены отключаются (`active = false`), веб-подписки с ответом 404/410 удаляются.

## 7. Настройки на сервере (без приватных ключей)

Файл `.env` бэкенда:

| Переменная | Назначение |
|---|---|
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Web Push — уже заданы |
| `APNS_KEY_FILE` | путь к файлу ключа Apple `AuthKey_XXXXXXXXXX.p8` на сервере |
| `APNS_KEY_ID` | Key ID этого ключа (10 символов) |
| `APNS_TEAM_ID` | Team ID аккаунта Apple Developer |
| `APNS_BUNDLE_ID` | необязательно, по умолчанию `ru.primedoor.field` |
| `FCM_SERVICE_ACCOUNT_FILE` | путь к JSON сервисного аккаунта Firebase на сервере |

Что нужно сделать в Apple: в Apple Developer создать ключ с включённым «Apple Push Notifications service (APNs)»,
скачать `.p8`, записать Key ID и Team ID; у App ID `ru.primedoor.field` включить Push Notifications.
Сервер ходит на `api.push.apple.com` (production) и `api.sandbox.push.apple.com` (sandbox) по полю `environment` устройства.

Что нужно сделать в Firebase: создать проект, добавить Android-приложение, в «Project settings → Service accounts»
сгенерировать приватный ключ (JSON). Сервер использует FCM HTTP v1 и адреса `oauth2.googleapis.com`, `fcm.googleapis.com`.

Файлы ключей хранятся только на сервере, вне папки проекта, с правами `600`.
Больше не нужны: `TELEGRAM_BOT_TOKEN`, `NOTIFY_DRIVER`, `SMS_GATEWAY_LOGIN`, `SMS_GATEWAY_PASSWORD`, `SMS_GATEWAY_URL`, `SMS_DIAGNOSTIC_DELAY_MS`.

## 8. Таблицы

`push_devices`: `id`, `user_id`, `platform`, `push_token`, `device_id` (уникальный), `environment`, `app_id`, `active`, `created_at`, `updated_at`.
`push_log`: `id`, `created_at`, `user_id`, `channel`, `event`, `request_id`, `title`, `status`, `attempts`, `error`.
`push_subscriptions` — без изменений. Таблицы создаются при запуске сервера.
