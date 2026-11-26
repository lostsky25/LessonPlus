import { Body, Controller, Headers, HttpException, Inject, Post, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SUBSCRIPTION_ACTIVATION } from '../application/tokens.js';
import type { SubscriptionActivation } from '../application/subscription-activation.js';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && uuidPattern.test(value);
}

function problem(status: number, code: string, title: string, detail: string): HttpException {
  const type = `urn:lessonplus:problem:${code.replaceAll('_', '-')}`;
  return new HttpException({ type, title, status, code, detail }, status);
}

@ApiTags('subscriptions')
@Controller('v1/subscriptions')
export class SubscriptionsController {
  constructor(
    @Inject(SUBSCRIPTION_ACTIVATION) private readonly activation: SubscriptionActivation,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Активировать абонемент' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', format: 'uuid' },
  })
  async activate(
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) response: { status(code: number): void },
  ) {
    if (!isUuid(idempotencyKey)) {
      throw problem(
        400,
        'invalid_request',
        'Некорректный запрос',
        'Idempotency-Key должен быть UUID.',
      );
    }
    if (
      !body ||
      typeof body !== 'object' ||
      Object.keys(body).length !== 2 ||
      !('studentId' in body) ||
      !('tariffId' in body) ||
      !isUuid(body.studentId) ||
      !isUuid(body.tariffId)
    ) {
      throw problem(
        400,
        'invalid_request',
        'Некорректный запрос',
        'Укажите UUID studentId и tariffId.',
      );
    }

    const result = await this.activation.activate(
      { studentId: body.studentId, tariffId: body.tariffId },
      idempotencyKey.toLowerCase(),
    );
    switch (result.kind) {
      case 'activated':
        response.status(result.statusCode);
        return result.body;
      case 'student_not_found':
        throw problem(404, 'not_found', 'Объект не найден', 'Ученик не найден.');
      case 'tariff_not_found':
        throw problem(404, 'not_found', 'Объект не найден', 'Тариф не найден.');
      case 'key_reused':
        throw problem(
          409,
          'idempotency_key_reused',
          'Ключ уже использован',
          'У этого ключа другое тело запроса.',
        );
      case 'unavailable':
        throw problem(
          503,
          'dependency_unavailable',
          'Операция временно недоступна',
          'Повторите запрос с тем же Idempotency-Key.',
        );
    }
  }
}
