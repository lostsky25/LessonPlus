import { setTimeout as delay } from 'node:timers/promises';
import { loadBusinessServiceConfig } from '@lessonplus/config';
import { loadLocalEnv } from '@lessonplus/config/local-env';
import type { EventEnvelope } from '@lessonplus/contracts';
import pg from 'pg';
import { OutboxPublisher } from './infrastructure/messaging/outbox-publisher.js';
import { sanitizeError } from './sanitize-error.js';

const POLL_MS = 1000;

interface OutboxRow {
  id: string;
  event_type: EventEnvelope['event_type'];
  schema_version: number;
  created_at: Date;
  correlation_id: string;
  payload: unknown;
}

async function wait(signal: AbortSignal): Promise<void> {
  await delay(POLL_MS, undefined, { signal }).catch((error: unknown) => {
    if (!signal.aborted) throw error;
  });
}

async function relaySession(
  databaseUrl: string,
  rabbitMqUrl: string,
  stop: AbortSignal,
  log: (message: string) => void,
): Promise<void> {
  const db = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 6000,
  });
  const databaseLost = new AbortController();
  db.on('error', (error) => databaseLost.abort(error));
  const idleSignal = AbortSignal.any([stop, databaseLost.signal]);
  const publisher = new OutboxPublisher(rabbitMqUrl);

  try {
    await db.connect();
    log('connected');
    let waitingForLeader = false;
    while (!idleSignal.aborted) {
      const { rows } = await db.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended('lessonplus.subscriptions.outbox-relay', 0)) AS acquired",
      );
      if (rows[0].acquired) break;
      if (!waitingForLeader) {
        log('standby');
        waitingForLeader = true;
      }
      await wait(idleSignal);
    }
    if (idleSignal.aborted) return;

    log('leader acquired');
    while (!idleSignal.aborted) {
      const { rows } = await db.query<OutboxRow>(`
        SELECT id, event_type, schema_version, created_at, correlation_id, payload
        FROM subscriptions.outbox_events
        WHERE published_at IS NULL
        ORDER BY created_at, id
        LIMIT 1
      `);
      if (idleSignal.aborted) break;
      const row = rows[0];
      if (!row) {
        await wait(idleSignal);
        continue;
      }

      const event: EventEnvelope = {
        event_id: row.id,
        event_type: row.event_type,
        schema_version: row.schema_version,
        occurred_at: row.created_at.toISOString(),
        correlation_id: row.correlation_id,
        payload: row.payload,
      };
      try {
        // Finish a publish already sent when SIGTERM arrives. A lost DB session stops it immediately.
        await publisher.publish(event, databaseLost.signal);
      } catch (error) {
        log(`publish failed ${row.id}: ${sanitizeError(error)}`);
        await publisher.close();
        await wait(idleSignal);
        continue;
      }
      databaseLost.signal.throwIfAborted();

      await db.query(
        'UPDATE subscriptions.outbox_events SET published_at = clock_timestamp() WHERE id = $1 AND published_at IS NULL',
        [row.id],
      );
      log(`published ${row.id}`);
    }

    databaseLost.signal.throwIfAborted();
  } finally {
    try {
      await publisher.close();
    } finally {
      // Closing this dedicated PostgreSQL session releases the leadership lock.
      await db.end();
    }
  }
}

async function main(): Promise<void> {
  loadLocalEnv(['DATABASE_URL', 'SUBSCRIPTIONS_DATABASE_URL', 'RABBITMQ_URL']);
  const config = loadBusinessServiceConfig(process.env, {
    serviceName: 'subscriptions-relay',
    schema: 'subscriptions',
    defaultPort: 3001,
    databaseUrlVariable: 'SUBSCRIPTIONS_DATABASE_URL',
  });
  const log = (message: string) => console.log(`[subscriptions-relay ${process.pid}] ${message}`);
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());

  while (!stop.signal.aborted) {
    try {
      await relaySession(config.databaseUrl, config.rabbitMqUrl, stop.signal, log);
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') throw error;
      log(`session failed: ${sanitizeError(error)}`);
    }
    await wait(stop.signal);
  }
}

main().catch((error: unknown) => {
  console.error(sanitizeError(error));
  process.exit(1);
});
