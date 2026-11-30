import { applyDecorators } from '@nestjs/common';
import { ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';

import {
  ApiErrorResponse,
  ApiProtected,
  ApiRateLimitResponse,
  AUTHORIZATION_UNAVAILABLE_DESCRIPTION,
} from '@/core/http/openapi';
import { USER_ID_PATTERN } from './user-id';

const PERMISSION_DENIED_DESCRIPTION =
  '`permission_denied`: the user lacks `users@read`. Returned before any ' +
  'lookup, so it never reveals whether the user exists.';

const BAD_USER_ID_DESCRIPTION =
  '`bad_request`: `userId` is not 1–128 ASCII letters, digits, `_` or `-`. ' +
  'Checked before authentication.';

const RATE_LIMIT_DESCRIPTION =
  'too many reads by this user: 120/min for their own data, 60/min for ' +
  "someone else's (plus the global per-IP limit).";

/** The 503 of a route that reads `dependency` after the rights checks. */
const unavailableDescription = (dependency: string) =>
  `${AUTHORIZATION_UNAVAILABLE_DESCRIPTION} Or \`service_unavailable\`: ` +
  `${dependency} could not be read. Retry later.`;

/**
 * OpenAPI for the users read controller (1.4): the tag, the `userId`
 * parameter and every error the chain returns before the handler
 * (cookie auth, 400, 401, 403 with both codes, 429).
 *
 * The 503 and 404 differ per route, so each route documents its own.
 */
export const ApiUsersRead = () =>
  applyDecorators(
    ApiTags('Users'),
    ApiProtected({
      permissionDenied: PERMISSION_DENIED_DESCRIPTION,
      // Someone else's id without `users@read_any` → `ownership_denied`.
      ownership: true,
    }),
    ApiParam({
      name: 'userId',
      description:
        'The user id (a UUID). Any other id of the allowed format passes ' +
        'the format check and returns 404 after the rights checks.',
      schema: {
        type: 'string',
        minLength: 1,
        maxLength: 128,
        pattern: USER_ID_PATTERN.source,
      },
    }),
    ApiErrorResponse(400, BAD_USER_ID_DESCRIPTION),
    // Replaces the generic per-IP 429 from `ApiProtected`.
    ApiRateLimitResponse(RATE_LIMIT_DESCRIPTION),
  );

/** `GET /users/{userId}`: the safe profile's 404 and 503. */
export const ApiUserProfileErrors = () =>
  applyDecorators(
    ApiErrorResponse(
      404,
      '`not_found`: the user does not exist. Returned only after the ' +
        'rights checks.',
    ),
    ApiErrorResponse(503, unavailableDescription('the user database')),
  );

/**
 * `GET /users/{userId}/photo`: the WebP bytes with their headers, and the
 * 404 and 503. The 200 sets its own `content`, so the error responses keep
 * `application/json` (a route-level `@ApiProduces('image/webp')` would
 * mark the JSON errors as WebP too).
 */
export const ApiUserPhotoResponses = () =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description: 'The photo, streamed through the API.',
      content: {
        'image/webp': { schema: { type: 'string', format: 'binary' } },
      },
      headers: {
        'X-Content-Type-Options': {
          description: 'Stops the browser guessing another type.',
          schema: { type: 'string', enum: ['nosniff'] },
        },
        'Cache-Control': {
          description: "Only the user's own browser may cache it, briefly.",
          schema: { type: 'string', example: 'private, max-age=300' },
        },
      },
    }),
    ApiErrorResponse(
      404,
      '`not_found`: the user does not exist, has no photo, or is ' +
        '`deleting` / `deleted`. Returned only after the rights checks.',
    ),
    ApiErrorResponse(
      503,
      unavailableDescription(
        'the user database or the file storage (or the stored photo is missing)',
      ),
    ),
  );
