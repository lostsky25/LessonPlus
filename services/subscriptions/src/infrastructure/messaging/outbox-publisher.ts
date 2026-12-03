import amqp, { type ChannelModel, type ConfirmChannel } from 'amqplib';
import type { EventEnvelope } from '@lessonplus/contracts';

const EXCHANGE = 'lessonplus.events';
const TIMEOUT_MS = 5000;

function bounded<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const wait = signal ? AbortSignal.any([signal, deadline]) : deadline;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(wait.reason);
    if (wait.aborted) abort();
    else wait.addEventListener('abort', abort, { once: true });
    void operation.then(resolve, reject).finally(() => wait.removeEventListener('abort', abort));
  });
}

export class OutboxPublisher {
  private connection?: ChannelModel;
  private channel?: ConfirmChannel;

  constructor(private readonly url: string) {}

  async publish(event: EventEnvelope, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const channel = this.channel ?? (await this.connect(signal));
    signal.throwIfAborted();

    let returned = false;
    const onReturn = () => {
      // Only one publish is in flight on this channel. RabbitMQ sends return before confirm.
      returned = true;
    };
    channel.on('return', onReturn);
    try {
      await bounded(
        new Promise<void>((resolve, reject) => {
          channel.publish(
            EXCHANGE,
            event.event_type,
            Buffer.from(JSON.stringify(event)),
            {
              mandatory: true,
              persistent: true,
              contentType: 'application/json',
              messageId: event.event_id,
              correlationId: event.correlation_id,
              type: event.event_type,
            },
            (error) => {
              if (error) reject(error);
              else if (returned)
                reject(new Error('RabbitMQ basic.return: событие не маршрутизировано'));
              else resolve();
            },
          );
        }),
        signal,
      );
    } finally {
      channel.off('return', onReturn);
    }
  }

  async close(): Promise<void> {
    const connection = this.connection;
    this.channel = undefined;
    this.connection = undefined;
    if (!connection) return;

    try {
      await bounded(connection.close());
    } catch (error) {
      // A connection already closed by the broker needs no cleanup.
      if (error instanceof Error && error.name === 'TimeoutError') throw error;
    }
  }

  private async connect(signal: AbortSignal): Promise<ConfirmChannel> {
    const connection = await amqp.connect(this.url, { timeout: TIMEOUT_MS });
    this.connection = connection;
    // Pending confirms/RPCs report channel failures through their callbacks or promises.
    connection.on('error', () => {});
    signal.throwIfAborted();

    const channel = await bounded(connection.createConfirmChannel(), signal);
    channel.on('error', () => {});
    await bounded(channel.assertExchange(EXCHANGE, 'topic', { durable: true }), signal);
    this.channel = channel;
    return channel;
  }
}
