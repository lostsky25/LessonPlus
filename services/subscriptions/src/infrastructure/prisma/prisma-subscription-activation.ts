import { randomUUID } from 'node:crypto';
import {
  type ActivatedSubscription,
  type ActivationRequest,
  type ActivationResult,
  prepareActivation,
  type SubscriptionActivation,
} from '../../application/subscription-activation.js';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaOutboxEventStore } from './prisma-outbox-event.store.js';
import type { PrismaService } from './prisma.service.js';

export class PrismaSubscriptionActivation implements SubscriptionActivation {
  constructor(private readonly prisma: PrismaService) {}

  async activate(request: ActivationRequest, idempotencyKey: string): Promise<ActivationResult> {
    const scope = {
      actorKind: 'anonymous',
      actorId: 'public',
      method: 'POST',
      pathTemplate: '/v1/subscriptions',
      idempotencyKey,
    };
    const fingerprint = JSON.stringify({
      studentId: request.studentId,
      tariffId: request.tariffId,
    });

    for (let attempt = 0; ; attempt++) {
      try {
        return await this.prisma.client.$transaction(
          async (tx): Promise<ActivationResult> => {
            await tx.$queryRaw`
              SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(
                ${scope.actorKind}::text, ${scope.actorId}::text, ${scope.method}::text,
                ${scope.pathTemplate}::text, ${scope.idempotencyKey}::text
              )::text, 0))
            `;
            const saved = await tx.httpIdempotencyKey.findUnique({
              where: { actorKind_actorId_method_pathTemplate_idempotencyKey: scope },
            });
            if (saved) {
              if (saved.fingerprint !== fingerprint) return { kind: 'key_reused' };
              return {
                kind: 'activated',
                statusCode: saved.statusCode,
                body: saved.responseBody as unknown as ActivatedSubscription,
              };
            }

            const student = await tx.student.findUnique({
              where: { id: request.studentId },
              select: { id: true },
            });
            if (!student) return { kind: 'student_not_found' };

            const tariff = await tx.tariff.findUnique({
              where: { id: request.tariffId },
              select: { id: true, lessonCount: true, validityDays: true },
            });
            if (!tariff) return { kind: 'tariff_not_found' };

            const now = new Date();
            const { body, event } = prepareActivation(student.id, tariff, now);
            await tx.subscription.create({
              data: {
                id: body.id,
                studentId: body.studentId,
                tariffId: body.tariffId,
                status: body.status,
                activatedAt: now,
                expiresAt: new Date(body.expiresAt),
              },
            });

            const rights = Array.from({ length: tariff.lessonCount }, () => ({
              id: randomUUID(),
              subscriptionId: body.id,
              studentId: body.studentId,
              status: 'available',
              createdAt: now,
            }));
            await tx.lessonRight.createMany({ data: rights });
            await tx.rightOperation.createMany({
              data: rights.map((right) => ({
                id: randomUUID(),
                rightId: right.id,
                kind: 'created',
                toStatus: right.status,
                eventId: event.event_id,
                occurredAt: now,
              })),
            });
            await new PrismaOutboxEventStore(tx).save(event);
            await tx.httpIdempotencyKey.create({
              data: {
                id: randomUUID(),
                ...scope,
                fingerprint,
                statusCode: 201,
                responseBody: { ...body },
                createdAt: now,
              },
            });
            return { kind: 'activated', statusCode: 201, body };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
        );
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError) {
          if (error.code === 'P2034' && attempt < 3) continue;
          if (['P1001', 'P1002', 'P1017', 'P2024', 'P2028', 'P2034'].includes(error.code)) {
            return { kind: 'unavailable' };
          }
        }
        throw error;
      }
    }
  }
}
