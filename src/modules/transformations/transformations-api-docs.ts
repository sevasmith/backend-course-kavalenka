import { applyDecorators } from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiCookieAuth,
  ApiOkResponse,
  ApiResponse,
  type SchemaObject,
} from '@nestjs/swagger';

import {
  ACCESS_TOKEN_COOKIE,
  ApiCsrfHeader,
  ApiErrorResponse,
  ApiRateLimitResponse,
  AUTHORIZATION_UNAVAILABLE_DESCRIPTION,
  CSRF_REJECTED_DESCRIPTION,
  ApiProtected,
  INVALID_SESSION_DESCRIPTION,
} from '@/core/http/openapi';
import { TRANSFORMATION_FILE_FIELD } from './transformation-upload';
import {
  TransformationStorageStatus,
  type TransformationSaveStatus,
} from './transformation.types';
import {
  SAVE_STATUS_HEADER,
  TRANSFORMATION_ID_HEADER,
} from './transformed-file-response';
import type { TransformationFormats } from './transformer.registry';

/** 403 from `RbacGuard` on every transformation route (2.1, 2.2). */
const CONVERT_PERMISSION_DENIED_DESCRIPTION =
  '`permission_denied`: the user lacks `transformations@convert`. Returned ' +
  'before the file is read.';

/** Whole MiB when the limit is a whole number of MiB, otherwise bytes. */
const formatLimit = (bytes: number) =>
  bytes % (1024 * 1024) === 0 ? `${bytes / 1024 / 1024} MiB` : `${bytes} bytes`;

/**
 * The optional `save` text field of every transformation route (2.0; the
 * saving itself is 2.4). A text field, so `"true"` / `"false"`, not a
 * JSON boolean.
 */
export const TRANSFORMATION_SAVE_FIELD: SchemaObject = {
  type: 'string',
  enum: ['true', 'false'],
  default: 'false',
  description:
    'Whether to also save the result, to download it again later. The ' +
    'answer is the converted file either way and never waits for the ' +
    `saving: \`${SAVE_STATUS_HEADER}\` says how it started, the history ` +
    '(`storageStatus`) how it ended. Any other value → 400.',
};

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
  /** One more thing whose failure is a 503, e.g. "the image library". */
  unavailable?: string;
}

/** "a, b or c". */
const listOf = (items: readonly string[]) =>
  items.length < 2
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;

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
  unavailable,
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
        '(reading stops at the limit), the result is over its limit, or the ' +
        'file needs too much memory to convert (send a smaller or simpler one).',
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
      '`service_unavailable`: ' +
        listOf([
          'the history database',
          'the temporary area',
          ...(unavailable ? [unavailable] : []),
        ]) +
        ' is unavailable, or too many transformations are waiting already ' +
        '(try again later); no result is returned. Or ' +
        AUTHORIZATION_UNAVAILABLE_DESCRIPTION,
    ),
    ApiErrorResponse(
      504,
      '`gateway_timeout`: the transformation did not finish in time; no ' +
        'partial result is returned.',
    ),
  );

/** Every value `X-Save-Status` can have; `available` comes only later. */
const SAVE_STATUSES = Object.values(TransformationStorageStatus).filter(
  (status): status is TransformationSaveStatus =>
    status !== TransformationStorageStatus.AVAILABLE,
);

export interface ApiConvertedFileResponseOptions {
  /** Every `Content-Type` the route can answer with. */
  contentTypes: readonly string[];
  /** One `converted.<ext>` name, for the header example. */
  exampleFileName: string;
  /** Replaces the default text. */
  description?: string;
  /** The route's own headers, added to the shared ones. */
  headers?: Record<string, { description: string; schema: SchemaObject }>;
}

/**
 * A **200** with a converted file, fresh or saved (2.4), and the headers
 * `convertedFileResponse` sets.
 */
export const ApiConvertedFileResponse = ({
  contentTypes,
  exampleFileName,
  description = 'The converted file, as an attachment.',
  headers = {},
}: ApiConvertedFileResponseOptions) =>
  ApiResponse({
    status: 200,
    description,
    content: Object.fromEntries(
      contentTypes.map((contentType) => [
        contentType,
        { schema: { type: 'string', format: 'binary' } },
      ]),
    ),
    headers: {
      'Content-Disposition': {
        description: 'A fixed name; the original file name is never used.',
        schema: {
          type: 'string',
          example: `attachment; filename="${exampleFileName}"`,
        },
      },
      'X-Content-Type-Options': {
        description: 'Stops the browser guessing another type.',
        schema: { type: 'string', enum: ['nosniff'] },
      },
      'Cache-Control': {
        description: "The user's own data: no cache keeps a copy.",
        schema: { type: 'string', enum: ['no-store'] },
      },
      ...headers,
    },
  });

/**
 * The **200** of a transformation route (2.0; 2.1 and 2.2 §1.3.1): the file
 * plus the two headers `transformedFileResponse` adds (2.4 §1.3.1).
 */
export const ApiTransformedFileResponse = (
  options: Pick<
    ApiConvertedFileResponseOptions,
    'contentTypes' | 'exampleFileName'
  >,
) =>
  ApiConvertedFileResponse({
    ...options,
    headers: {
      [TRANSFORMATION_ID_HEADER]: {
        description:
          'The id of this transformation: the `id` of its history item and ' +
          'the `itemId` of the download routes.',
        schema: { type: 'string', format: 'uuid' },
      },
      [SAVE_STATUS_HEADER]: {
        description:
          '`not_requested` without `save=true`; `pending` when the result ' +
          'is being saved in the background; `error` when saving could not ' +
          'start (the file is still returned). The final state is ' +
          '`storageStatus` in the history.',
        schema: { type: 'string', enum: SAVE_STATUSES },
      },
    },
  });

const FORMATS_PERMISSION_DENIED_DESCRIPTION =
  '`permission_denied`: the user lacks `transformations@convert`.';

export interface ApiTransformationFormatsResponseOptions {
  /** What the list holds, e.g. "Four source formats with three targets each." */
  description: string;
  /** Every source format, for the `source` enum. */
  sources: readonly string[];
  /** Every target format, for the `target` enum. */
  targets: readonly string[];
  /** The exact answer, in the documented order. */
  example: readonly TransformationFormats[];
}

/**
 * The **200** of a `GET …/convert/formats` route (2.1 §1.3.3, 2.2 §1.3.4)
 * and the errors of a protected read: no CSRF, since a `GET` changes
 * nothing.
 */
export const ApiTransformationFormatsResponse = ({
  description,
  sources,
  targets,
  example,
}: ApiTransformationFormatsResponseOptions) =>
  applyDecorators(
    ApiOkResponse({
      description,
      schema: {
        type: 'array',
        items: {
          type: 'object',
          required: ['source', 'target'],
          properties: {
            source: { type: 'string', enum: [...sources] },
            target: {
              type: 'array',
              items: { type: 'string', enum: [...targets] },
            },
          },
        },
        example,
      },
    }),
    ApiProtected({ permissionDenied: FORMATS_PERMISSION_DENIED_DESCRIPTION }),
  );
