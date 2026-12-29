import {
  ArgumentMetadata,
  BadRequestException,
  createParamDecorator,
  ExecutionContext,
  PipeTransform,
  RawBodyRequest,
  Type,
  UnsupportedMediaTypeException,
  ValidationPipe,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { apiError, ErrorCode } from './api-error';
import { containsRepeatedKey } from './json-repeated-key';

/**
 * Whether the request says its body is JSON: `application/json`, any case,
 * with or without parameters such as `; charset=utf-8`.
 */
function isJsonContentType(header: string | undefined): boolean {
  const mediaType = header?.split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

/**
 * The parsed request body, or an error:
 * - 415 if the body is not JSON. Fastify also parses form and plain-text
 *   bodies, but a strict route's contract is JSON only, and the
 *   repeated-key scan below is only meaningful on JSON text;
 * - 400 if its JSON repeated a key.
 *
 * A custom decorator on purpose: the global `ValidationPipe` skips custom
 * decorators, so it can't strip unknown fields before the route's own pipe
 * sees them (with `@Body()` the global pipe runs first).
 *
 * The repeat is only visible in the raw bytes, which Nest keeps when the app
 * is created with `rawBody: true` (`main.ts`). Without them the check can't
 * run, so a body without `rawBody` fails loudly (500) instead of passing
 * unchecked.
 */
export const StrictJsonBody = createParamDecorator(
  (_data: unknown, context: ExecutionContext): unknown => {
    const request = context
      .switchToHttp()
      .getRequest<RawBodyRequest<FastifyRequest>>();
    if (request.body === undefined) {
      // No body at all: the pipe answers 400.
      return undefined;
    }
    if (!isJsonContentType(request.headers['content-type'])) {
      throw new UnsupportedMediaTypeException(
        apiError(
          ErrorCode.UNSUPPORTED_MEDIA_TYPE,
          'Content-Type must be application/json',
        ),
      );
    }
    if (request.rawBody === undefined) {
      throw new Error('rawBody is missing: create the app with rawBody: true');
    }
    if (containsRepeatedKey(request.rawBody.toString('utf8'))) {
      throw new BadRequestException(['body must not repeat a key']);
    }
    return request.body;
  },
);

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What a body pipe does with a field the DTO doesn't have. */
export interface StrictValidationOptions {
  /** `reject` (default): 400. `strip`: removed, the handler never sees it. */
  unknownFields?: 'reject' | 'strip';
}

/**
 * Validates a body against `dto` like the global pipe, except that an
 * unknown field is an error, not stripped (`forbidNonWhitelisted`; see
 * `unknownFields`), and the body must be a JSON object. The error format
 * stays the same: `message` is the list of failed rules.
 *
 * Created with `new`, one per DTO, not by Nest's injector.
 */
export class StrictValidationPipe<T extends object> implements PipeTransform<
  unknown,
  Promise<T>
> {
  private readonly validation: ValidationPipe;

  constructor(
    private readonly dto: Type<T>,
    { unknownFields = 'reject' }: StrictValidationOptions = {},
  ) {
    this.validation = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: unknownFields === 'reject',
      transform: true,
      validateCustomDecorators: true,
      expectedType: dto,
    });
  }

  async transform(body: unknown, metadata: ArgumentMetadata): Promise<T> {
    if (!isPlainObject(body)) {
      throw new BadRequestException(['body must be a JSON object']);
    }
    return (await this.validation.transform(body, {
      ...metadata,
      metatype: this.dto,
    })) as T;
  }
}

/**
 * A JSON body checked strictly (theory 1.5 §1.4): not JSON → 415; a
 * repeated key, an unknown field or a failed rule → 400. With
 * `{ unknownFields: 'strip' }` an unknown field is removed instead
 * (`task.md` §1); every other rule stays.
 */
export const StrictBody = <T extends object>(
  dto: Type<T>,
  options?: StrictValidationOptions,
): ParameterDecorator => StrictJsonBody(new StrictValidationPipe(dto, options));
