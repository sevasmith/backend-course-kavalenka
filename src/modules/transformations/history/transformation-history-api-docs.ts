import { applyDecorators } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';

import {
  ApiErrorResponse,
  ApiProtected,
  ApiRateLimitResponse,
  AUTHORIZATION_UNAVAILABLE_DESCRIPTION,
} from '@/core/http/openapi';
import { BAD_USER_ID_DESCRIPTION } from '@/modules/users/users-api-docs';
import { USER_ID_PATTERN } from '@/modules/users/user-id';
import { IMAGE_DIRECTIONS } from '../image/image-transformers.registrar';
import { TEXT_TRANSFORMERS } from '../text/text-transformers';
import {
  TransformationStatus,
  TransformationType,
} from '../transformation.types';
import { TransformationHistoryPage } from './transformation-history-item';
import {
  HISTORY_DEFAULT_LIMIT,
  HISTORY_MAX_LIMIT,
} from './transformation-history-query';

/** The Swagger UI tag of the 2.1–2.4 routes, so they show together. */
export const TAG = 'Transformations';

/** The `userId` of the admin history and download (2.4) routes. */
export const ApiTargetUserIdParam = () =>
  ApiParam({
    name: 'userId',
    description:
      'The target user id (a UUID). Any other id of the allowed format ' +
      'passes the format check and returns 404 after the rights checks.',
    schema: {
      type: 'string',
      minLength: 1,
      maxLength: 128,
      pattern: USER_ID_PATTERN.source,
    },
  });

/**
 * Every direction the text (2.1) and image (2.2) registrars put into the
 * `TransformerRegistry`. The query pipe reads `registry.list()` on each
 * request, but a decorator runs before any instance exists, so the docs
 * read the same two lists the registrars register. A spec checks they
 * match the registry.
 */
const DIRECTIONS = [...TEXT_TRANSFORMERS, ...IMAGE_DIRECTIONS];

const unique = (values: readonly string[]) => [...new Set(values)];

/** Every published source format, in registration order. */
export const HISTORY_SOURCE_FORMATS = unique(
  DIRECTIONS.map(({ source }) => source),
);

/** Every published target format, in registration order. */
export const HISTORY_TARGET_FORMATS = unique(
  DIRECTIONS.map(({ target }) => target),
);

const DATE_TIME_RULE =
  'A UTC date-time ending in `Z`, e.g. `2026-01-31T00:00:00Z` (fractions ' +
  'up to microseconds).';

/**
 * The 8 query parameters the pipe accepts (theory 2.3 §1.3.1), all
 * optional. Anything else, `userId` included, is a 400.
 */
const ApiTransformationHistoryQuery = () =>
  applyDecorators(
    ApiQuery({
      name: 'cursor',
      required: false,
      description:
        'The `nextCursor` of the previous page, as returned. Omit it for the ' +
        'first page. Must come with the same `limit` and filters.',
      schema: { type: 'string', minLength: 1 },
    }),
    ApiQuery({
      name: 'limit',
      required: false,
      description:
        'Page size: a plain decimal integer (no sign or leading zero).',
      schema: {
        type: 'integer',
        minimum: 1,
        maximum: HISTORY_MAX_LIMIT,
        default: HISTORY_DEFAULT_LIMIT,
      },
    }),
    ApiQuery({
      name: 'type',
      required: false,
      description: '`file` for text formats (2.1), `image` for images (2.2).',
      schema: { type: 'string', enum: Object.values(TransformationType) },
    }),
    ApiQuery({
      name: 'sourceFormat',
      required: false,
      description: 'A published source format; with `type`, one of that type.',
      schema: { type: 'string', enum: HISTORY_SOURCE_FORMATS },
    }),
    ApiQuery({
      name: 'targetFormat',
      required: false,
      description: 'A published target format; with `type`, one of that type.',
      schema: { type: 'string', enum: HISTORY_TARGET_FORMATS },
    }),
    ApiQuery({
      name: 'status',
      required: false,
      schema: { type: 'string', enum: Object.values(TransformationStatus) },
    }),
    ApiQuery({
      name: 'createdAtFrom',
      required: false,
      description: `Inclusive lower bound of \`createdAt\`. ${DATE_TIME_RULE}`,
      schema: { type: 'string', format: 'date-time' },
    }),
    ApiQuery({
      name: 'createdAtTo',
      required: false,
      description:
        'Exclusive upper bound of `createdAt`; must be after ' +
        `\`createdAtFrom\`. ${DATE_TIME_RULE}`,
      schema: { type: 'string', format: 'date-time' },
    }),
  );

/** The query part of the 400; checked after the rights. */
const BAD_QUERY_DESCRIPTION =
  '`bad_request`: an unknown or repeated parameter (`userId` included), an ' +
  `empty \`cursor\`, \`limit\` outside 1–${HISTORY_MAX_LIMIT}, a value ` +
  'outside the enums (a format must also belong to `type` when it is ' +
  'given), a date that is not UTC, or `createdAtFrom` not before ' +
  '`createdAtTo`. Or `invalid_cursor`: the cursor is malformed, tampered ' +
  'with, expired or made for another `limit` or filters (one answer for ' +
  'all). Checked after the rights.';

const RATE_LIMIT_DESCRIPTION =
  'more than 60 requests a minute by this user, both history routes ' +
  'together (instead of the global per-IP limit). 401 and 403 are not ' +
  'counted.';

/** The 503 causes after the rights; `extra` adds the route's own. */
const unavailableDescription = (extra: string[] = []) =>
  `${AUTHORIZATION_UNAVAILABLE_DESCRIPTION} Or \`service_unavailable\`: ` +
  [
    ...extra,
    'the history database could not be read or the query timed out',
    'the cursor signing keys are not ready',
  ].join(', or ') +
  '. Never a partial page. Retry later.';

const pageResponse = (description: string) =>
  ApiOkResponse({ type: TransformationHistoryPage, description });

/** OpenAPI for `GET /api/transformations/history` (theory 2.3 §1.3.2). */
export const ApiTransformationHistoryDocs = () =>
  applyDecorators(
    ApiTags(TAG),
    ApiOperation({
      summary: 'Read your own transformation history',
      description:
        'Needs `transformations@history`, checked before the query and any ' +
        'read. The owner is always the signed-in user; there is no ' +
        '`userId` parameter. Metadata only: no file contents, file names ' +
        'or personal data.',
    }),
    ApiProtected({
      permissionDenied:
        '`permission_denied`: the user lacks `transformations@history`. ' +
        'Returned before the query is validated and before any history is ' +
        'read.',
    }),
    ApiTransformationHistoryQuery(),
    pageResponse(
      'One page of your history, newest first. Transformations made after ' +
        'the first page are not included while paging with its cursor.',
    ),
    ApiErrorResponse(400, BAD_QUERY_DESCRIPTION),
    // Replaces the generic per-IP 429 and 503 from `ApiProtected`.
    ApiRateLimitResponse(RATE_LIMIT_DESCRIPTION),
    ApiErrorResponse(503, unavailableDescription()),
  );

/**
 * OpenAPI for `GET /admin/users/{userId}/transformations/history` (theory
 * 2.3 §1.3.3): the Self docs plus the `userId` parameter, its 400 and the
 * 404 after the rights.
 */
export const ApiAdminTransformationHistoryDocs = () =>
  applyDecorators(
    ApiTags(TAG),
    ApiOperation({
      summary: "Read a user's transformation history",
      description:
        'Needs `transformations@history_any`, checked before the user is ' +
        'looked up, so the answer never says whether the user exists. Same ' +
        'query, cursor and page as `GET /api/transformations/history`.',
    }),
    ApiProtected({
      permissionDenied:
        '`permission_denied`: the user lacks `transformations@history_any`. ' +
        'Returned before the target user is looked up, whether they exist ' +
        'or not.',
    }),
    ApiTargetUserIdParam(),
    ApiTransformationHistoryQuery(),
    pageResponse(
      "One page of the user's history, newest first. A `deleted` user " +
        'exists, so the answer is an empty page, not 404.',
    ),
    ApiErrorResponse(
      400,
      `${BAD_USER_ID_DESCRIPTION} Or ${BAD_QUERY_DESCRIPTION}`,
    ),
    ApiErrorResponse(
      404,
      '`not_found`: the user does not exist. Returned only after the ' +
        'rights checks and the query validation.',
    ),
    ApiRateLimitResponse(RATE_LIMIT_DESCRIPTION),
    ApiErrorResponse(
      503,
      unavailableDescription(['the target user could not be looked up']),
    ),
  );
