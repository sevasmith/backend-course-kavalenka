import {
  BadRequestException,
  createParamDecorator,
  ExecutionContext,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { apiError, ErrorCode } from '@/core/http/api-error';

/**
 * The header of a deletion acceptance (1.6 §1.3.2, §1.3.3). The client
 * creates it from 16 random bytes before the request, and it becomes the
 * `jobId`: if the 202 is lost, the client already knows its receipt.
 */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/** Exactly 32 lowercase hex characters (16 bytes); the `jobId` format. */
export const IDEMPOTENCY_KEY_PATTERN = /^[0-9a-f]{32}$/;

/**
 * The validated `Idempotency-Key` header, or 400. Missing, empty, repeated
 * (Fastify joins repeats into one string with `, `), uppercase or any other
 * length all fail the same pattern. The value itself is never logged or
 * echoed in the error.
 */
export const IdempotencyKey = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string => {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const value = request.headers[IDEMPOTENCY_KEY_HEADER.toLowerCase()];
    if (typeof value !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
      throw new BadRequestException(
        apiError(
          ErrorCode.BAD_REQUEST,
          'Idempotency-Key must be 32 lowercase hex characters',
        ),
      );
    }
    return value;
  },
);
