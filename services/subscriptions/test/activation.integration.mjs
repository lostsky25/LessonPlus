import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { env } from 'node:process';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { AppModule } from '../dist/app.module.js';
import { HttpExceptionFilter } from '../dist/presentation/http-exception.filter.js';

test('activation is atomic and concurrent requests replay the original response', async (t) => {
  const databaseUrl = env.SUBSCRIPTIONS_TEST_DATABASE_URL;
  assert.ok(databaseUrl, 'Set SUBSCRIPTIONS_TEST_DATABASE_URL to a disposable migrated database');

  const client = new pg.Client(databaseUrl);
  await client.connect();
  t.after(() => client.end());

  const studentId = randomUUID();
  const tariffId = randomUUID();
  const idempotencyKey = randomUUID();
  await client.query(
    "INSERT INTO subscriptions.students (id, display_name, created_at) VALUES ($1, 'Student', now())",
    [studentId],
  );
  await client.query(
    `INSERT INTO subscriptions.tariffs
       (id, name, lesson_count, validity_days, transfer_limit, notice_period_hours, created_at)
     VALUES ($1, 'Tariff', 4, 30, 1, 12, now())`,
    [tariffId],
  );

  const app = await NestFactory.create(
    AppModule.register({
      serviceName: 'subscriptions',
      schema: 'subscriptions',
      host: '127.0.0.1',
      port: 0,
      databaseUrl,
      rabbitMqUrl: 'amqp://127.0.0.1:5672',
    }),
    { logger: false },
  );
  t.after(() => app.close());
  app.useGlobalFilters(new HttpExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const url = `${await app.getUrl()}/v1/subscriptions`;

  async function activate(body, key = idempotencyKey) {
    const response = await globalThis.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  async function counts() {
    const { rows } = await client.query(
      `SELECT
         (SELECT count(*)::int FROM subscriptions.subscriptions WHERE student_id = $1) AS subscriptions,
         (SELECT count(*)::int FROM subscriptions.lesson_rights WHERE student_id = $1) AS rights,
         (SELECT count(*)::int FROM subscriptions.right_operations o
          JOIN subscriptions.lesson_rights r ON r.id = o.right_id WHERE r.student_id = $1) AS journal,
         (SELECT count(*)::int FROM subscriptions.outbox_events WHERE payload->>'studentId' = $1::text) AS outbox,
         (SELECT count(*)::int FROM subscriptions.http_idempotency_keys WHERE idempotency_key = $2) AS keys`,
      [studentId, idempotencyKey],
    );
    return rows[0];
  }

  assert.equal((await activate({ studentId, tariffId }, 'invalid')).status, 400);
  assert.equal((await activate({ studentId, tariffId: randomUUID() })).status, 404);

  // An exception at commit proves rollback even after the outbox and key inserts succeeded.
  const triggerName = `test_activation_${studentId.replaceAll('-', '')}`;
  await client.query(`
    CREATE FUNCTION subscriptions.${triggerName}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'test activation rollback';
    END;
    $$;
    CREATE CONSTRAINT TRIGGER ${triggerName}
      AFTER INSERT ON subscriptions.outbox_events DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (NEW.payload->>'studentId' = '${studentId}')
      EXECUTE FUNCTION subscriptions.${triggerName}();
  `);
  try {
    assert.equal((await activate({ studentId, tariffId })).status, 500);
    assert.deepEqual(await counts(), {
      subscriptions: 0,
      rights: 0,
      journal: 0,
      outbox: 0,
      keys: 0,
    });
  } finally {
    await client.query(`
      DROP TRIGGER ${triggerName} ON subscriptions.outbox_events;
      DROP FUNCTION subscriptions.${triggerName}();
    `);
  }

  const [first, concurrent] = await Promise.all([
    activate({ studentId, tariffId }),
    activate({ tariffId, studentId }),
  ]);
  assert.equal(first.status, 201);
  assert.deepEqual(concurrent, first);
  assert.deepEqual(await activate({ studentId, tariffId }), first);
  assert.equal(first.body.balance, 4);
  assert.equal(
    Date.parse(first.body.expiresAt) - Date.parse(first.body.activatedAt),
    30 * 86_400_000,
  );
  const conflict = await activate({ studentId, tariffId: randomUUID() });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'idempotency_key_reused');
  assert.deepEqual(await counts(), { subscriptions: 1, rights: 4, journal: 4, outbox: 1, keys: 1 });

  const {
    rows: [event],
  } = await client.query(
    "SELECT * FROM subscriptions.outbox_events WHERE payload->>'studentId' = $1",
    [studentId],
  );
  const { balance: _balance, id, ...payload } = first.body;
  assert.equal(event.event_type, 'SubscriptionActivated');
  assert.equal(event.schema_version, 1);
  assert.equal(event.published_at, null);
  assert.deepEqual(event.payload, { subscriptionId: id, ...payload });
  assert.equal(event.created_at.toISOString(), first.body.activatedAt);
  const {
    rows: [subscription],
  } = await client.query(
    'SELECT activated_at, expires_at FROM subscriptions.subscriptions WHERE id = $1',
    [id],
  );
  assert.equal(subscription.activated_at.toISOString(), first.body.activatedAt);
  assert.equal(subscription.expires_at.toISOString(), first.body.expiresAt);

  const { rows: journal } = await client.query(
    `SELECT o.kind, o.from_status, o.to_status, o.event_id, r.status, r.booking_id, r.transfer_id
     FROM subscriptions.right_operations o
     JOIN subscriptions.lesson_rights r ON r.id = o.right_id
     WHERE r.subscription_id = $1`,
    [id],
  );
  assert.deepEqual(
    journal,
    Array.from({ length: 4 }, () => ({
      kind: 'created',
      from_status: null,
      to_status: 'available',
      event_id: event.id,
      status: 'available',
      booking_id: null,
      transfer_id: null,
    })),
  );
});
