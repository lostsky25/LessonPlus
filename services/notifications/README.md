# notifications

Сервис получает `SubscriptionActivated` из quorum-очереди `lessonplus.notifications.events`, привязанной к topic-обменнику `lessonplus.events` по одноимённому ключу. Он создаёт поручение `pending` с каналом `imitation` и запись в `processed_events` в одной транзакции. Повтор с тем же `event_id` подтверждается после завершения транзакции без создания второго поручения.

При ошибке сохранения получатель отправляет копию в одну из пяти очередей повтора с задержками 1 с, 5 с, 30 с, 2 мин и 10 мин. Постоянная ошибка или исчерпание повторов направляет исходное тело в `lessonplus.notifications.events.dlq` с причиной в `x-error-reason`. Получатель подтверждает исходную доставку после publisher confirm без `basic.return`. В Compose политики RabbitMQ импортируются при запуске. Для внешнего брокера импортируйте [те же политики](../../infra/rabbitmq/notification-policies.json) в используемый vhost.

На отдельном тестовом стеке с чистой БД и запущенным сервисом проверьте последовательный и одновременный повторы из корня репозитория:

```sh
node --env-file=.env.example services/notifications/scripts/check-subscription-activation.mjs
```

Если стек использует другие адреса, передайте его `RABBITMQ_URL`, `NOTIFICATIONS_DATABASE_URL` и при необходимости `RABBITMQ_MANAGEMENT_URL`. Проверка публикует дважды пример из пакета контрактов, затем одновременно публикует две копии с отдельным `event_id`. Для каждой пары проверяет два подтверждения в брокере, одно поручение и одну запись в `processed_events`.

## Сквозная демонстрация

На выделенном стенде запустите PostgreSQL, RabbitMQ с Management, `subscriptions`, `notifications` и [relay](../subscriptions/README.md#запуск-двух-экземпляров-relay). Для стандартных адресов запускайте из корня:

```sh
node --env-file=.env.example --test services/notifications/scripts/check-delivery.mjs
```

Для других адресов передайте `SUBSCRIPTIONS_URL`, `SUBSCRIPTIONS_DATABASE_URL`, `NOTIFICATIONS_DATABASE_URL`, `RABBITMQ_URL` и при необходимости `RABBITMQ_MANAGEMENT_URL`. Скрипт создаёт тестовых ученика и тариф, активирует абонемент по HTTP и ждёт публикации relay. Затем он повторно публикует то же событие и отправляет копию с неподдерживаемой версией. Тест использует счётчик подтверждений RabbitMQ, поэтому на стенде нужна пустая DLQ и отдельная очередь без постороннего трафика.
