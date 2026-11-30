import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

import { apiError, ErrorCode } from '@/core/http/api-error';

/**
 * The `userId` format of the 1.4 routes: 1–128 ASCII letters, digits, `_`
 * and `-`. The character classes are explicit, so nothing outside ASCII
 * (e.g. `ü`, a full-width digit) can match.
 */
export const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Checks the `userId` path parameter (1.4 "Getting a User Profile").
 *
 * Wider than a UUID on purpose: a valid-format id that is not a UUID (e.g.
 * `abc`) passes here and becomes 404 after the rights checks, so the 403 of
 * a missing `users@read_any` can't be told apart from a format detail.
 *
 * Returns the value unchanged (no trim, no lowercasing): it is compared with
 * `actorUserId` exactly as sent.
 *
 * Errors: 400 `bad_request` with a neutral message that doesn't echo the
 * value back.
 */
@Injectable()
export class ParseUserIdPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (typeof value !== 'string' || !USER_ID_PATTERN.test(value)) {
      throw new BadRequestException(
        apiError(ErrorCode.BAD_REQUEST, 'Invalid user id'),
      );
    }

    return value;
  }
}
