# subscriptions

Сервис тарифов, абонементов и прав на занятия. Примените миграции сервиса перед запуском.

`POST /v1/subscriptions` принимает JSON с UUID `studentId` и `tariffId` и обязательный заголовок `Idempotency-Key` (UUID). Ученик и тариф должны уже существовать в схеме `subscriptions`. Для локального запуска их можно добавить через PostgreSQL от роли владельца схемы. Успешная активация возвращает `201` с абонементом и начальным остатком по тарифу. Повтор того же запроса возвращает сохранённый ответ. Другое тело с тем же ключом возвращает `409 idempotency_key_reused`.

В локальном каркасе без JWT область ключа использует одного анонимного вызывающего. Активация пишет событие `SubscriptionActivated` в outbox. Relay отправляет его в RabbitMQ.

Для интеграционной проверки соберите проект, примените миграции к отдельной тестовой базе и запустите из корня:

```sh
SUBSCRIPTIONS_TEST_DATABASE_URL=postgresql://... node --test services/subscriptions/test/activation.integration.mjs
```

Тест добавляет свои записи и временный триггер на outbox. Он проверяет откат при ошибке commit и повтор одного ключа в параллельных HTTP-запросах.

## Запуск двух экземпляров relay

Из корня репозитория после создания `.env`:

```sh
docker compose --profile relay up -d --build --scale subscriptions-relay=2 subscriptions-relay
docker compose logs -f subscriptions-relay
```

Compose дожидается миграций абонементов и готовности потребителя уведомлений. Для запуска на хосте после сборки выполните `pnpm --filter @lessonplus/subscriptions relay` в двух терминалах с одной PostgreSQL и одним RabbitMQ.

В логах `leader acquired` отмечает экземпляр, который получил блокировку PostgreSQL. Второй остаётся в `standby` и проверяет блокировку каждую секунду. При остановке ведущего его соединение закрывается и второй экземпляр получает блокировку. Для relay нужно прямое подключение к PostgreSQL или сессионный пул.

Relay читает строки с пустым `published_at` в порядке `created_at, id` и публикует по одной в `lessonplus.events` с ключом `event_type`. При ошибке он повторяет ту же строку через секунду. `published_at` заполняется после подтверждения RabbitMQ без `basic.return`. В случае сбоя между подтверждением и записью в PostgreSQL сообщение может быть доставлено повторно с тем же `event_id` в теле и `messageId` в AMQP.

Интеграционный тест relay запускается после сборки и миграций. Укажите пустую выделенную базу и отдельный RabbitMQ или vhost без потребителя уведомлений:

```sh
SUBSCRIPTIONS_TEST_DATABASE_URL=postgresql://... RELAY_TEST_RABBITMQ_URL=amqp://... \
  node --test services/subscriptions/scripts/check-outbox-relay.mjs
```
