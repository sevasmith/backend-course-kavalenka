import { applyDecorators } from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiCookieAuth,
  type SchemaObject,
} from '@nestjs/swagger';

import {
  ACCESS_TOKEN_COOKIE,
  ApiCsrfHeader,
  ApiErrorResponse,
  ApiRateLimitResponse,
  AUTHORIZATION_UNAVAILABLE_DESCRIPTION,
  CSRF_REJECTED_DESCRIPTION,
  INVALID_SESSION_DESCRIPTION,
} from '@/core/http/openapi';
import { TRANSFORMATION_FILE_FIELD } from './transformation-upload';

/** 403 from `RbacGuard` on every transformation route (2.1, 2.2). */
const CONVERT_PERMISSION_DENIED_DESCRIPTION =
  '`permission_denied`: the user lacks `transformations@convert`. Returned ' +
  'before the file is read.';

/** Whole MiB when the limit is a whole number of MiB, otherwise bytes. */
const formatLimit = (bytes: number) =>
  bytes % (1024 * 1024) === 0 ? `${bytes / 1024 / 1024} MiB` : `${bytes} bytes`;

export interface ApiTransformationFileBodyOptions {
  /** What the file must be, e.g. "A CSV, JSON or XML file". */
  description: string;
  /** The operation's text fields (`targetFormat`, `save`, …) and schemas. */
  fields?: Record<string, SchemaObject>;
  /** The text fields that must be sent; the `file` part always is. */
  requiredFields?: readonly string[];
}

/**
 * The `multipart/form-data` body of a transformation route: one binary
 * part named `file` plus the operation's text fields, as
 * `readTransformationUpload` reads it (task 6).
 */
export const ApiTransformationFileBody = ({
  description,
  fields = {},
  requiredFields = [],
}: ApiTransformationFileBodyOptions) =>
  applyDecorators(
    ApiConsumes('multipart/form-data'),
    ApiBody({
      description:
        `${description} Exactly one non-empty file part named ` +
        `\`${TRANSFORMATION_FILE_FIELD}\`; the only other parts allowed are ` +
        'the text fields below, each at most once. The original file name ' +
        'is never used as a path.',
      schema: {
        type: 'object',
        required: [TRANSFORMATION_FILE_FIELD, ...requiredFields],
        properties: {
          [TRANSFORMATION_FILE_FIELD]: { type: 'string', format: 'binary' },
          ...fields,
        },
      },
    }),
  );

export interface ApiTransformationErrorsOptions {
  /** The operation's input limit; one byte more → 413. */
  maxFileBytes: number;
  /** The operation's own 400 causes, e.g. "an invalid `quality`". */
  badRequest?: string;
  /** The formats and directions the operation supports, for the 415 text. */
  supported?: string;
}

/**
 * Every error a transformation route answers with (theory 2.0 §1.4, the
 * table in `transformation-errors.ts`): the authorization chain (401, 403
 * with `permission_denied` or `csrf_rejected`, 429) plus the shared
 * transformation errors (400, 413, 415, 503, 504).
 *
 * Written out instead of `ApiProtected` + `ApiProtectedWrite`: OpenAPI keeps
 * one response per status, and the 503 here has two causes (RBAC policy and
 * the transformation core), so each status is set exactly once.
 *
 * No 500: like every other route, a crash (Note 5) is a bug, not a contract.
 */
export const ApiTransformationErrors = ({
  maxFileBytes,
  badRequest,
  supported,
}: ApiTransformationErrorsOptions) =>
  applyDecorators(
    ApiCookieAuth(ACCESS_TOKEN_COOKIE),
    ApiCsrfHeader(),
    ApiErrorResponse(
      400,
      '`bad_request`: no file or an empty one, another part name, a second ' +
        'file, an unknown or repeated field, a broken multipart body, or the ' +
        'file structure is corrupted' +
        (badRequest ? `; ${badRequest}` : '') +
        '.',
    ),
    ApiErrorResponse(401, INVALID_SESSION_DESCRIPTION),
    ApiErrorResponse(
      403,
      `${CONVERT_PERMISSION_DENIED_DESCRIPTION} Or ${CSRF_REJECTED_DESCRIPTION}`,
    ),
    ApiErrorResponse(
      413,
      `\`payload_too_large\`: the file is over ${formatLimit(maxFileBytes)} ` +
        '(reading stops at the limit), or the result is over its limit.',
    ),
    ApiErrorResponse(
      415,
      '`unsupported_media_type`: the body is not `multipart/form-data`, the ' +
        'format or direction is not supported, or the content does not ' +
        'match the declared format.' +
        (supported ? ` Supported: ${supported}.` : ''),
    ),
    ApiRateLimitResponse(),
    ApiErrorResponse(
      503,
      '`service_unavailable`: the history database or the temporary area ' +
        'is unavailable; no result is returned. Or ' +
        AUTHORIZATION_UNAVAILABLE_DESCRIPTION,
    ),
    ApiErrorResponse(
      504,
      '`gateway_timeout`: the transformation did not finish in time; no ' +
        'partial result is returned.',
    ),
  );
