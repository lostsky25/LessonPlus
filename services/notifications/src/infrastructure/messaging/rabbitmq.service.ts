import { setTimeout as delay } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import amqp, { type ChannelModel, type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import type { MessageBrokerProbe } from '../../application/ports.js';
import type { SubscriptionActivationStore } from '../../application/subscription-activation.js';
import { sanitizeError } from '../../sanitize-error.js';
import {
  declareNotificationQueues,
  forward,
  type ForwardRoute,
  INPUT_QUEUE,
  RETRY_COUNT,
  RETRY_DELAYS,
} from './notification-routing.js';
import { parseSubscriptionActivation } from './subscription-activated.js';

const RETRY_DELAY_MS = 1000;

export class RabbitMqService implements MessageBrokerProbe {
  private readonly logger = new Logger(RabbitMqService.name);
  private connection: ChannelModel | undefined;
  private worker: Promise<void> | undefined;
  private ready = false;
  private stopping = false;

  constructor(
    private readonly url: string,
    private readonly activations: SubscriptionActivationStore,
  ) {}

  onModuleInit(): void {
    this.worker = this.run();
  }

  async ping(): Promise<void> {
    if (!this.ready) {
      throw new Error('Получатель SubscriptionActivated не подключён');
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    this.ready = false;
    if (this.connection) {
      await this.closeConnection(this.connection);
    }
    await this.worker;
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      try {
        await this.consume();
      } catch (error) {
        if (!this.stopping) {
          this.logger.warn('RabbitMQ недоступен: ' + sanitizeError(error));
        }
      }
      if (!this.stopping) {
        await delay(RETRY_DELAY_MS);
      }
    }
  }

  private async consume(): Promise<void> {
    const connection = await amqp.connect(this.url, { timeout: 3000 });
    this.connection = connection;
    let inFlight: Promise<void> | undefined;
    let disconnected = false;
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const finish = () => {
      disconnected = true;
      this.ready = false;
      resolveClosed();
    };
    const onError = (error: unknown) => {
      this.logger.warn('Ошибка RabbitMQ: ' + sanitizeError(error));
      finish();
    };
    connection.on('error', onError);
    connection.once('close', finish);

    try {
      if (this.stopping) {
        return;
      }
      const channel = await connection.createConfirmChannel();
      channel.on('error', onError);
      channel.once('close', finish);
      await declareNotificationQueues(channel);
      await channel.prefetch(1);
      await channel.consume(
        INPUT_QUEUE,
        (message) => {
          if (!message) {
            finish();
            return;
          }
          inFlight = this.handle(channel, message, () => !disconnected).catch(onError);
        },
        { noAck: false },
      );
      this.ready = !this.stopping && !disconnected;
      await closed;
    } finally {
      finish();
      await this.closeConnection(connection);
      await inFlight;
      this.connection = undefined;
    }
  }

  private async handle(
    channel: ConfirmChannel,
    message: ConsumeMessage,
    isConnected: () => boolean,
  ): Promise<void> {
    const parsed = parseSubscriptionActivation(message.content);
    const retryCount: unknown = message.properties.headers?.[RETRY_COUNT];
    const count = retryCount === undefined ? 0 : retryCount;
    let route: ForwardRoute | undefined;
    if (
      typeof count !== 'number' ||
      !Number.isInteger(count) ||
      count < 0 ||
      count > RETRY_DELAYS.length
    ) {
      route = { reason: 'invalid_retry_count' };
    } else if ('reason' in parsed) {
      route = { reason: parsed.reason };
    } else {
      try {
        await this.activations.record(parsed.activation);
      } catch (error) {
        this.logger.warn('Не удалось сохранить поручение: ' + sanitizeError(error));
        route =
          count < RETRY_DELAYS.length ? { retryCount: count + 1 } : { reason: 'retry_exhausted' };
      }
      if (!route) {
        if (isConnected()) channel.ack(message);
        return;
      }
    }
    const eventId = 'activation' in parsed ? parsed.activation.eventId : undefined;
    while (!this.stopping && isConnected()) {
      if (await forward(channel, message, route, eventId)) {
        if (isConnected()) channel.ack(message);
        this.logger.log(
          JSON.stringify({
            queue: INPUT_QUEUE,
            action: 'retryCount' in route ? 'retry' : 'dlq',
            ...route,
          }),
        );
        return;
      }
      this.logger.warn(JSON.stringify({ queue: INPUT_QUEUE, action: 'publish_failed' }));
      await delay(RETRY_DELAY_MS);
    }
  }

  private async closeConnection(connection: ChannelModel): Promise<void> {
    try {
      await connection.close();
    } catch {
      // The broker may have closed the connection first.
    }
  }
}
