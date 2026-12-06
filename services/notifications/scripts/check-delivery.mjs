import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { env } from 'node:process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import amqp from 'amqplib';
import pg from 'pg';

const exchange = 'lessonplus.events';
const queue = 'lessonplus.notifications.events';
const dlq = queue + '.dlq';

async function waitFor(description, check) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(250);
  }
  throw new Error('Время ожидания истекло: ' + description);
}

test('HTTP activation → outbox relay → notification, duplicate and DLQ', async (t) => {
  assert.ok(env.SUBSCRIPTIONS_DATABASE_URL && env.NOTIFICATIONS_DATABASE_URL && env.RABBITMQ_URL);
  const subscriptions = new pg.Client(env.SUBSCRIPTIONS_DATABASE_URL);
  const notifications = new pg.Client(env.NOTIFICATIONS_DATABASE_URL);
  t.after(() => Promise.allSettled([subscriptions.end(), notifications.end()]));
  await Promise.all([subscriptions.connect(), notifications.connect()]);
  const broker = new URL(env.RABBITMQ_URL);
  const connection = await amqp.connect(broker.href, { timeout: 5000 });
  t.after(() => connection.close());
  const publisher = await connection.createConfirmChannel();
  const vhost = decodeURIComponent(broker.pathname.slice(1)) || '/';
  const management = new URL(
    '/api/queues/' + encodeURIComponent(vhost) + '/' + queue,
    env.RABBITMQ_MANAGEMENT_URL ?? `http://${broker.hostname}:15672`,
  );
  const credentials =
    decodeURIComponent(broker.username) + ':' + decodeURIComponent(broker.password);
  async function stats() {
    const response = await globalThis.fetch(management, {
      headers: { authorization: 'Basic ' + Buffer.from(credentials).toString('base64') },
      signal: globalThis.AbortSignal.timeout(3000),
    });
    if (response.status === 404) return null;
    assert.ok(response.ok, 'RabbitMQ Management HTTP ' + response.status);
    return response.json();
  }
  const baseline = await waitFor('запуск получателя', async () => {
    const current = await stats();
    return current?.consumers > 0 && current.messages === 0 && current;
  });
  assert.equal((await publisher.checkQueue(dlq)).messageCount, 0, 'Use an isolated, empty DLQ');

  const studentId = randomUUID();
  const tariffId = randomUUID();
  await subscriptions.query(
    "INSERT INTO subscriptions.students (id, display_name, created_at) VALUES ($1, 'Demo', now())",
    [studentId],
  );
  await subscriptions.query(
    `INSERT INTO subscriptions.tariffs
       (id, name, lesson_count, validity_days, transfer_limit, notice_period_hours, created_at)
     VALUES ($1, 'Demo', 4, 30, 1, 12, now())`,
    [tariffId],
  );
  const response = await globalThis.fetch(
    new URL('/v1/subscriptions', env.SUBSCRIPTIONS_URL ?? 'http://127.0.0.1:3001'),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ studentId, tariffId }),
      signal: globalThis.AbortSignal.timeout(5000),
    },
  );
  assert.equal(response.status, 201);
  const event = await waitFor('relay публикует событие', async () => {
    const { rows } = await subscriptions.query(
      `SELECT id AS event_id, event_type, schema_version, created_at AS occurred_at,
              correlation_id, payload FROM subscriptions.outbox_events
       WHERE payload->>'studentId' = $1 AND published_at IS NOT NULL`,
      [studentId],
    );
    assert.ok(rows.length <= 1);
    return rows[0];
  });

  async function counts(id) {
    const { rows } = await notifications.query(
      `SELECT (SELECT count(*)::int FROM notifications.notifications WHERE source_event_id = $1) AS intents,
              (SELECT count(*)::int FROM notifications.processed_events WHERE id = $1) AS processed`,
      [id],
    );
    return rows[0];
  }
  const baselineAcks = baseline.message_stats?.ack ?? 0;
  const waitForAcks = (count) =>
    waitFor(
      'подтверждение доставки',
      async () => ((await stats())?.message_stats?.ack ?? 0) >= count,
    );
  await waitForAcks(baselineAcks + 1);
  assert.deepEqual(await counts(event.event_id), { intents: 1, processed: 1 });
  t.diagnostic('Активация через HTTP и relay создала одно поручение');

  async function publish(data) {
    const body = Buffer.from(JSON.stringify(data));
    publisher.publish(exchange, data.event_type, body, {
      persistent: true,
      messageId: data.event_id,
      correlationId: data.correlation_id,
      contentType: 'application/json',
    });
    await publisher.waitForConfirms();
    return body;
  }

  await publish(event);
  await waitForAcks(baselineAcks + 2);
  assert.deepEqual(await counts(event.event_id), { intents: 1, processed: 1 });
  t.diagnostic('Повторная доставка сохранила одно поручение');

  const invalid = { ...event, event_id: randomUUID(), schema_version: 999 };
  const original = await publish(invalid);
  const deadLetter = await waitFor('ошибочное сообщение в DLQ', () => publisher.get(dlq));
  assert.equal(deadLetter.properties.messageId, invalid.event_id);
  assert.equal(deadLetter.properties.headers['x-error-reason'], 'unsupported_schema_version');
  assert.deepEqual(deadLetter.content, original);
  await waitForAcks(baselineAcks + 3);
  assert.deepEqual(await counts(invalid.event_id), { intents: 0, processed: 0 });
  publisher.ack(deadLetter);
  t.diagnostic('DLQ сохранила исходное тело, messageId и причину unsupported_schema_version');
});
