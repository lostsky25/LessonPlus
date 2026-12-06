import type { ConfirmChannel, ConsumeMessage } from 'amqplib';
import { SUBSCRIPTION_ACTIVATED } from './subscription-activated.js';

const PREFIX = 'lessonplus.notifications';
export const INPUT_QUEUE = PREFIX + '.events';
const RETRY_EXCHANGE = PREFIX + '.retry';
const DEAD_LETTER_EXCHANGE = PREFIX + '.dlx';
export const RETRY_DELAYS = [1000, 5000, 30_000, 120_000, 600_000] as const;
export const RETRY_COUNT = 'x-retry-count';

export async function declareNotificationQueues(channel: ConfirmChannel): Promise<void> {
  const quorum = { durable: true, arguments: { 'x-queue-type': 'quorum' } };
  await channel.assertExchange('lessonplus.events', 'topic', { durable: true });
  await channel.assertExchange(RETRY_EXCHANGE, 'direct', { durable: true });
  await channel.assertExchange(DEAD_LETTER_EXCHANGE, 'direct', { durable: true });
  await channel.assertQueue(INPUT_QUEUE + '.dlq', {
    ...quorum,
    arguments: { ...quorum.arguments, 'x-delivery-limit': -1, 'x-overflow': 'reject-publish' },
  });
  await channel.bindQueue(INPUT_QUEUE + '.dlq', DEAD_LETTER_EXCHANGE, 'failed');
  await channel.assertQueue(INPUT_QUEUE, quorum);
  await channel.bindQueue(INPUT_QUEUE, RETRY_EXCHANGE, 'return');
  for (const [index, messageTtl] of RETRY_DELAYS.entries()) {
    await channel.assertQueue(`${RETRY_EXCHANGE}.${index + 1}`, { ...quorum, messageTtl });
  }
  await channel.bindQueue(INPUT_QUEUE, 'lessonplus.events', SUBSCRIPTION_ACTIVATED);
}

export type ForwardRoute = { retryCount: number } | { reason: string };

// With prefetch=1 this channel has one forwarded publication in flight.
export async function forward(
  channel: ConfirmChannel,
  message: ConsumeMessage,
  route: ForwardRoute,
  eventId?: string,
): Promise<boolean> {
  const retry = 'retryCount' in route;
  const properties = message.properties;
  let returned = false;
  const onReturn = () => {
    returned = true;
  };
  channel.on('return', onReturn);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<boolean>((resolve, reject) => {
      // Reconnect on timeout so a late basic.return cannot be attributed to the next copy.
      timer = setTimeout(() => reject(new Error('RabbitMQ publisher confirm timeout')), 5000);
      channel.publish(
        retry ? '' : DEAD_LETTER_EXCHANGE,
        retry ? `${RETRY_EXCHANGE}.${route.retryCount}` : 'failed',
        message.content,
        {
          mandatory: true,
          persistent: true,
          contentType: properties.contentType,
          contentEncoding: properties.contentEncoding,
          correlationId: properties.correlationId,
          messageId: eventId ?? properties.messageId,
          type: properties.type,
          headers: {
            ...properties.headers,
            ...(retry ? { [RETRY_COUNT]: route.retryCount } : { 'x-error-reason': route.reason }),
          },
        },
        (error) => resolve(!error && !returned),
      );
    });
  } finally {
    clearTimeout(timer);
    channel.off('return', onReturn);
  }
}
