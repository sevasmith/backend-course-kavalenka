import {
  ArgumentMetadata,
  BadRequestException,
  createParamDecorator,
  ExecutionContext,
  Injectable,
  PipeTransform,
  RawBodyRequest,
  UnsupportedMediaTypeException,
  ValidationPipe,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { containsRepeatedKey } from '@/core/http/json-repeated-key';
import { UPDATE_USER_FIELDS, UpdateUserDto } from './dto/update-user.dto';

/**
 * Unlike the global pipe, an unknown field is an error, not stripped
 * (`forbidNonWhitelisted`). The error format stays the same: `message` is
 * the list of failed rules.
 */
const strictValidation = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  validateCustomDecorators: true,
  expectedType: UpdateUserDto,
});

/**
 * Checks the shape of a PATCH body (theory 1.5 §1.3.1), all of it before the
 * database:
 * - a JSON object, not an array, string or nothing;
 * - at least one field (an empty body is a 400);
 * - only `displayName`, `email`, `status` (anything else is a 400);
 * - each value by its rule (`UpdateUserDto`), after normalization.
 *
 * "At most 3 unique fields" follows: there are only 3 allowed names, and a
 * repeated key is rejected by `@UpdateUserBody()` before this pipe.
 */
@Injectable()
export class UpdateUserBodyPipe implements PipeTransform<
  unknown,
  Promise<UpdateUserDto>
> {
  async transform(
    body: unknown,
    metadata: ArgumentMetadata,
  ): Promise<UpdateUserDto> {
    if (!isPlainObject(body)) {
      throw new BadRequestException(['body must be a JSON object']);
    }
    if (Object.keys(body).length === 0) {
      throw new BadRequestException([
        `body must contain at least one of: ${UPDATE_USER_FIELDS.join(', ')}`,
      ]);
    }

    return (await strictValidation.transform(body, {
      ...metadata,
      metatype: UpdateUserDto,
    })) as UpdateUserDto;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
 *   bodies, but this route's contract is JSON only, and the repeated-key
 *   scan below is only meaningful on JSON text;
 * - 400 if its JSON repeated a key.
 *
 * A custom decorator on purpose: the global `ValidationPipe` skips custom
 * decorators, so it can't strip unknown fields before `UpdateUserBodyPipe`
 * sees them (with `@Body()` the global pipe runs first).
 *
 * The repeat is only visible in the raw bytes, which Nest keeps when the app
 * is created with `rawBody: true` (`main.ts`). Without them the check can't
 * run, so a body without `rawBody` fails loudly (500) instead of passing
 * unchecked.
 */
const StrictJsonBody = createParamDecorator(
  (_data: unknown, context: ExecutionContext): unknown => {
    const request = context
      .switchToHttp()
      .getRequest<RawBodyRequest<FastifyRequest>>();
    if (request.body === undefined) {
      // No body at all: `UpdateUserBodyPipe` answers 400.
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

/** The validated body of `PATCH /users/{userId}`. */
export const UpdateUserBody = (): ParameterDecorator =>
  StrictJsonBody(UpdateUserBodyPipe);
