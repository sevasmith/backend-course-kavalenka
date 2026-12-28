import { randomBytes } from 'node:crypto';

import {
  BadRequestException,
  createParamDecorator,
  ExecutionContext,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { apiError, ErrorCode } from '@/core/http/api-error';
import {
  HeaderFormat,
  OptionalHeaderFormat,
} from '@/core/http/param-format.guard';

/**
 * The header of a deletion acceptance (1.6 §1.3.2, §1.3.3). The client
 * creates it from 16 random bytes before the request, and it becomes the
 * `jobId`: if the 202 is lost, the client already knows its receipt.
 *
 * Required on `deletion-confirm`: the user loses the session there, so the
 * receipt is the only way to the job. Optional on an admin's `DELETE`: the
 * admin keeps the session and can simply repeat the request.
 */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/** Exactly 32 lowercase hex characters (16 bytes); the `jobId` format. */
export const IDEMPOTENCY_KEY_PATTERN = /^[0-9a-f]{32}$/;

const IDEMPOTENCY_KEY_BYTES = 16;

/** A `jobId` for a request without the header: from a CSPRNG, same format. */
export function generateIdempotencyKey(): string {
  return randomBytes(IDEMPOTENCY_KEY_BYTES).toString('hex');
}

/**
 * Checks the `Idempotency-Key` format in `ParamFormatGuard`, right after the
 * path and before the session (1.6 §1.3.2 step 1, §1.3.3 step 1): a request
 * without a valid key is a 400 whether or not the caller is logged in.
 * `@IdempotencyKey()` then reads the same, already checked value.
 */
export const RequireIdempotencyKey = () =>
  HeaderFormat({ [IDEMPOTENCY_KEY_HEADER]: IDEMPOTENCY_KEY_PATTERN });

/**
 * The same early check, but only if the header was sent: a missing key
 * passes, a malformed one (empty and repeated too) is still a 400 before the
 * session. Goes with `@OptionalIdempotencyKey()`.
 */
export const ValidateIdempotencyKeyIfSent = () =>
  OptionalHeaderFormat({ [IDEMPOTENCY_KEY_HEADER]: IDEMPOTENCY_KEY_PATTERN });

/**
 * The validated `Idempotency-Key` header, or 400. Missing, empty, repeated
 * (Fastify joins repeats into one string with `, `), uppercase or any other
 * length all fail the same pattern. The value itself is never logged or
 * echoed in the error.
 */
export const IdempotencyKey = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string =>
    assertIdempotencyKey(readIdempotencyKey(context)),
);

/**
 * Like `@IdempotencyKey()`, but `undefined` when the header was not sent. An
 * empty header was sent, so it is a 400, not "no key".
 */
export const OptionalIdempotencyKey = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string | undefined => {
    const value = readIdempotencyKey(context);
    return value === undefined ? undefined : assertIdempotencyKey(value);
  },
);

function readIdempotencyKey(context: ExecutionContext): unknown {
  const request = context.switchToHttp().getRequest<FastifyRequest>();
  return request.headers[IDEMPOTENCY_KEY_HEADER.toLowerCase()];
}

function assertIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw new BadRequestException(
      apiError(
        ErrorCode.BAD_REQUEST,
        'Idempotency-Key must be 32 lowercase hex characters',
      ),
    );
  }
  return value;
}
