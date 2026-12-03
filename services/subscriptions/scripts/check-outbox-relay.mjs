import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import process from 'node:process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import amqp from 'amqplib';
import pg from 'pg';

const entry = fileURLToPath(new URL('../dist/outbox-relay.js', import.meta.url));
const exchange = 'lessonplus.events';
const routingKey = 'SubscriptionActivated';

async function until(description, check) {
  const end = Date.now() + 15_000;
  do {
    const result = await check();
    if (result) return result;
    await delay(50);
  } while (Date.now() < end);
  throw new Error(`Timed out: ${description}`);
}

test('relay elects one publisher, takes over after a crash and preserves event IDs on retry', async (t) => {
  const databaseUrl = process.env.SUBSCRIPTIONS_TEST_DATABASE_URL;
  const rabbitMqUrl = process.env.RELAY_TEST_RABBITMQ_URL;
  assert.ok(databaseUrl && rabbitMqUrl, 'Set test PostgreSQL and RabbitMQ URLs');

  const db = new pg.Client(databaseUrl);
  await db.connect();
  t.after(() => db.end());
  assert.equal(
    (await db.query('SELECT 1 FROM subscriptions.outbox_events LIMIT 1')).rowCount,
    0,
    'Use a fresh disposable database',
  );

  const connection = await amqp.connect(rabbitMqUrl);
  t.after(() => connection.close());
  const channel = await connection.createChannel();
  await channel.assertExchange(exchange, 'topic', { durable: true });
  const { queue } = await channel.assertQueue('', { exclusive: true });

  function startRelay() {
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, DATABASE_URL: databaseUrl, RABBITMQ_URL: rabbitMqUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    const relay = { child, exited, logs: '' };
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        relay.logs += chunk;
      });
    }
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      t.diagnostic(relay.logs.trim());
    });
    return relay;
  }

  async function enqueue() {
    const now = new Date();
    const event = {
      event_id: randomUUID(),
      event_type: routingKey,
      schema_version: 1,
      occurred_at: now.toISOString(),
      correlation_id: randomUUID(),
      payload: {
        subscriptionId: randomUUID(),
        studentId: randomUUID(),
        tariffId: randomUUID(),
        status: 'active',
        activatedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
      },
    };
    await db.query(
      `INSERT INTO subscriptions.outbox_events (id, event_type, schema_version, created_at, correlation_id, payload)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        event.event_id,
        event.event_type,
        event.schema_version,
        event.occurred_at,
        event.correlation_id,
        event.payload,
      ],
    );
    return event;
  }

  async function publishedAt(event) {
    const { rows } = await db.query(
      'SELECT published_at FROM subscriptions.outbox_events WHERE id = $1',
      [event.event_id],
    );
    return rows[0].published_at;
  }

  async function receive(event) {
    const message = await until('RabbitMQ delivery', () => channel.get(queue, { noAck: true }));
    assert.deepEqual(JSON.parse(message.content.toString()), event);
    assert.equal(message.properties.messageId, event.event_id);
    assert.equal(message.properties.correlationId, event.correlation_id);
    assert.equal(message.properties.deliveryMode, 2);
    assert.equal(message.fields.routingKey, routingKey);
  }

  const relays = [startRelay(), startRelay()];
  await until('both relays connected', () =>
    relays.every((relay) => relay.logs.includes('connected')),
  );
  const leader = await until('first leader', () =>
    relays.find((relay) => relay.logs.includes('leader acquired')),
  );
  const standby = relays.find((relay) => relay !== leader);
  await until('second relay is on standby', () => standby.logs.includes('standby'));

  const first = await enqueue();
  await until('mandatory return', () =>
    leader.logs.includes(`publish failed ${first.event_id}: Error: RabbitMQ basic.return`),
  );
  assert.equal(await publishedAt(first), null);
  await channel.bindQueue(queue, exchange, routingKey);
  await receive(first);
  await until('first published_at', () => publishedAt(first));
  assert.equal(standby.logs.includes('leader acquired'), false);
  assert.equal(await channel.get(queue, { noAck: true }), false);

  leader.child.kill('SIGKILL');
  assert.deepEqual(await leader.exited, [null, 'SIGKILL']);
  await until('standby promotion', () => standby.logs.includes('leader acquired'));
  const second = await enqueue();
  await receive(second);
  await until('second published_at', () => publishedAt(second));

  await db.query(`
    CREATE FUNCTION subscriptions.test_relay_publication_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'test relay publication marker failure';
    END;
    $$;
    CREATE TRIGGER test_relay_publication_failure
      BEFORE UPDATE OF published_at ON subscriptions.outbox_events
      FOR EACH ROW EXECUTE FUNCTION subscriptions.test_relay_publication_failure();
  `);
  const retry = await enqueue();
  try {
    await receive(retry);
    await until('failed PostgreSQL update', () =>
      standby.logs.includes('test relay publication marker failure'),
    );
    assert.equal(await publishedAt(retry), null);
  } finally {
    await db.query(`
      DROP TRIGGER test_relay_publication_failure ON subscriptions.outbox_events;
      DROP FUNCTION subscriptions.test_relay_publication_failure();
    `);
  }
  await receive(retry);
  await until('retry published_at', () => publishedAt(retry));
  assert.equal(await channel.get(queue, { noAck: true }), false);
  standby.child.kill('SIGTERM');
  assert.deepEqual(await standby.exited, [0, null]);
});
