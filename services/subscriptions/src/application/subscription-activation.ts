import { randomUUID } from 'node:crypto';
import type { EventEnvelope } from '@lessonplus/contracts';

export interface ActivationRequest {
  studentId: string;
  tariffId: string;
}

export interface ActivatedSubscription extends ActivationRequest {
  id: string;
  status: 'active';
  activatedAt: string;
  expiresAt: string;
  balance: number;
}

export type ActivationResult =
  | { kind: 'activated'; statusCode: number; body: ActivatedSubscription }
  | { kind: 'student_not_found' | 'tariff_not_found' | 'key_reused' | 'unavailable' };

export interface SubscriptionActivation {
  activate(request: ActivationRequest, idempotencyKey: string): Promise<ActivationResult>;
}

export function prepareActivation(
  studentId: string,
  tariff: { id: string; lessonCount: number; validityDays: number },
  now: Date,
) {
  const id = randomUUID();
  const activatedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + tariff.validityDays * 86_400_000).toISOString();
  const payload = {
    studentId,
    tariffId: tariff.id,
    status: 'active',
    activatedAt,
    expiresAt,
  } as const;
  const event: EventEnvelope = {
    event_id: randomUUID(),
    event_type: 'SubscriptionActivated',
    schema_version: 1,
    occurred_at: activatedAt,
    correlation_id: randomUUID(),
    payload: { subscriptionId: id, ...payload },
  };
  const body: ActivatedSubscription = { id, ...payload, balance: tariff.lessonCount };
  return { body, event };
}
