import { applyDecorators } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBody,
  ApiConsumes,
  ApiExtraModels,
  ApiHeader,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiSecurity,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';

import {
  ApiErrorResponse,
  ApiProtected,
  ApiProtectedWrite,
  ApiRateLimitResponse,
  AUTHORIZATION_UNAVAILABLE_DESCRIPTION,
  INVALID_SESSION_DESCRIPTION,
} from '@/core/http/openapi';
import { MAX_UPLOAD_FILE_BYTES } from '@/core/http/multipart';
import {
  DeletionAcceptedDto,
  DeletionChallengeAcceptedDto,
  DeletionChallengeUnavailableErrorDto,
  DeletionStatusDto,
  ResendDeletionChallengeDto,
} from './dto/deletion-challenge.dto';
import {
  EmailChangeAcceptedDto,
  EmailChangeUnavailableErrorDto,
  ResendEmailChangeDto,
  StartEmailChangeDto,
} from './dto/email-change.dto';
import { EMAIL_MAX_LENGTH } from './dto/user-fields';
import { UserListPageResponse } from './dto/user-list-page.dto';
import { UPDATE_USER_FIELDS, UpdateUserDto } from './dto/update-user.dto';
import { UserProfileResponse } from './dto/user-profile.dto';
import { DELETION_RECEIPT_HEADER } from './deletion-status.service';
import { IDEMPOTENCY_KEY_HEADER } from './idempotency-key';
import { PHOTO_FIELD_NAME } from './photo-upload';
import { USER_ID_PATTERN } from './user-id';
import {
  USER_LIST_NAME_SEARCH_MAX_LENGTH,
  USER_LIST_ORDER_VALUES,
  USER_LIST_SEARCH_BY_VALUES,
  USER_LIST_SEARCH_MIN_LENGTH,
  USER_LIST_SORT_VALUES,
} from './user-list-params';
import {
  USER_LIST_DEFAULT_LIMIT,
  USER_LIST_MAX_LIMIT,
} from './user-list-query';
import { UserStatus } from './user.types';

const PERMISSION_DENIED_DESCRIPTION =
  '`permission_denied`: the user lacks `users@read`. Returned before any ' +
  'lookup, so it never reveals whether the user exists.';

/** The `userId` rule alone, for routes that check it after the rights. */
export const USER_ID_FORMAT_DESCRIPTION =
  '`bad_request`: `userId` is not 1–128 ASCII letters, digits, `_` or `-`.';

/** 400 of every `/users/{userId}` route, from `ParamFormatGuard`. */
export const BAD_USER_ID_DESCRIPTION = `${USER_ID_FORMAT_DESCRIPTION} Checked before authentication.`;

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

// ---------------------------------------------------------------------------
// Changing user data (1.5). Every route below changes data, so `CsrfGuard`
// checks it: the CSRF header and `csrf_rejected` in its 403. The route-level
// 400, 401, 403, 429 and 503 replace the controller's read texts.
// ---------------------------------------------------------------------------

const UPDATE_PERMISSION_DENIED_DESCRIPTION =
  '`permission_denied`: the user lacks `users@update`. Returned before any ' +
  'lookup, so it never reveals whether the user exists.';

const JSON_ONLY_DESCRIPTION =
  '`unsupported_media_type`: the body is not `application/json`.';

const USERS_WRITE_RATE_LIMIT_DESCRIPTION =
  'too many changes by this user: 30 an hour, shared by `PATCH`, the photo ' +
  'upload and the photo removal (plus the global per-IP limit).';

const NOT_EDITABLE_DESCRIPTION =
  'the user is `pending`, `deleting` or `deleted`';

const NOT_FOUND_AFTER_RIGHTS_DESCRIPTION =
  '`not_found`: the user does not exist. Returned only after the rights ' +
  'checks.';

/** The 403 of a Self-only route: no `*_any` right opens someone else's id. */
const SELF_ONLY_FORBIDDEN_DESCRIPTION =
  `${UPDATE_PERMISSION_DENIED_DESCRIPTION} Or \`ownership_denied\`: ` +
  '`userId` is not your own id, whatever your rights (an admin changes ' +
  "someone's email with `PATCH`). Checked before any lookup.";

/** 401 of the email change routes: also when the user stopped being active. */
const EMAIL_CHANGE_SESSION_DESCRIPTION =
  `${INVALID_SESSION_DESCRIPTION} Also returned when the user stopped ` +
  'being `active` after the access check.';

const EMAIL_CHANGE_UNAVAILABLE_DESCRIPTION =
  `${AUTHORIZATION_UNAVAILABLE_DESCRIPTION} Or \`service_unavailable\`: ` +
  'nothing was committed (the database is down), or the email could not be ' +
  'sent after the commit. In the second case the challenge stays valid and ' +
  'the body adds `confirmationRequired`, `method`, `challengeId` and ' +
  '`retryAfterSeconds`: resend after that wait.';

/** `PATCH /users/{userId}`: the JSON body of 1–3 fields and every answer. */
export const ApiUpdateUserDocs = () =>
  applyDecorators(
    ApiExtraModels(UpdateUserDto),
    ApiBody({
      description:
        `1 to 3 fields from ${UPDATE_USER_FIELDS.map((f) => `\`${f}\``).join(', ')}. ` +
        'An empty body, an unknown field, a repeated key, `email: null` or ' +
        '`status: null` is a 400.',
      schema: {
        allOf: [{ $ref: getSchemaPath(UpdateUserDto) }],
        minProperties: 1,
        maxProperties: UPDATE_USER_FIELDS.length,
      },
    }),
    ApiOkResponse({
      type: UserProfileResponse,
      description:
        'The safe profile after the change. A request that changes nothing ' +
        'keeps `updatedAt`.',
    }),
    ApiProtectedWrite({
      permissionDenied:
        `${UPDATE_PERMISSION_DENIED_DESCRIPTION} Also when \`email\` or ` +
        '`status` is sent without `users@update_any`, even for your own ' +
        'profile.',
      ownership: true,
    }),
    ApiErrorResponse(
      400,
      `${BAD_USER_ID_DESCRIPTION} Or \`bad_request\`: the body is not a JSON ` +
        'object, is empty, repeats a key, has an unknown field or a value ' +
        'that breaks its rule.',
    ),
    ApiErrorResponse(404, NOT_FOUND_AFTER_RIGHTS_DESCRIPTION),
    ApiErrorResponse(
      409,
      `\`conflict\`: ${NOT_EDITABLE_DESCRIPTION}; the email is taken by ` +
        'another user; or blocking would leave no `active` holder of ' +
        '`rbac@manage`.',
    ),
    ApiErrorResponse(415, JSON_ONLY_DESCRIPTION),
    ApiRateLimitResponse(USERS_WRITE_RATE_LIMIT_DESCRIPTION),
    ApiErrorResponse(503, unavailableDescription('the user database')),
  );

/** `PUT /users/{userId}/photo`: one binary `file` part and every answer. */
export const ApiReplacePhotoDocs = () =>
  applyDecorators(
    ApiConsumes('multipart/form-data'),
    ApiBody({
      description:
        `Exactly one file part named \`${PHOTO_FIELD_NAME}\` and no other ` +
        `parts. JPEG, PNG or WebP, at most ${MAX_UPLOAD_FILE_BYTES / 1024 / 1024} MiB.`,
      schema: {
        type: 'object',
        required: [PHOTO_FIELD_NAME],
        properties: {
          [PHOTO_FIELD_NAME]: { type: 'string', format: 'binary' },
        },
      },
    }),
    ApiOkResponse({
      type: UserProfileResponse,
      description: 'The safe profile with the new `photoUrl`.',
    }),
    ApiProtectedWrite({
      permissionDenied: UPDATE_PERMISSION_DENIED_DESCRIPTION,
      ownership: true,
    }),
    ApiErrorResponse(
      400,
      `${BAD_USER_ID_DESCRIPTION} Or \`bad_request\`: not exactly one \`${PHOTO_FIELD_NAME}\` ` +
        'part, a broken multipart body, the file type and content disagree, ' +
        'corrupted or animated image, sides outside 64–4096 px, or the WebP ' +
        'is over 2 MiB after conversion.',
    ),
    ApiErrorResponse(404, NOT_FOUND_AFTER_RIGHTS_DESCRIPTION),
    ApiErrorResponse(409, `\`conflict\`: ${NOT_EDITABLE_DESCRIPTION}.`),
    ApiErrorResponse(
      413,
      `\`payload_too_large\`: the file is over ${MAX_UPLOAD_FILE_BYTES / 1024 / 1024} MiB; ` +
        'reading stops at the limit.',
    ),
    ApiErrorResponse(
      415,
      '`unsupported_media_type`: the body is not `multipart/form-data`, or ' +
        'the file is not a JPEG, PNG or WebP.',
    ),
    ApiRateLimitResponse(USERS_WRITE_RATE_LIMIT_DESCRIPTION),
    ApiErrorResponse(
      503,
      unavailableDescription('the file storage or the user database'),
    ),
  );

/** `DELETE /users/{userId}/photo`: no body, 204 and every answer. */
export const ApiClearPhotoDocs = () =>
  applyDecorators(
    ApiNoContentResponse({
      description:
        'The photo is removed, or there was none (a repeated DELETE gets ' +
        'the same answer). No body.',
    }),
    ApiProtectedWrite({
      permissionDenied: UPDATE_PERMISSION_DENIED_DESCRIPTION,
      ownership: true,
    }),
    ApiErrorResponse(400, BAD_USER_ID_DESCRIPTION),
    ApiErrorResponse(404, NOT_FOUND_AFTER_RIGHTS_DESCRIPTION),
    ApiErrorResponse(409, `\`conflict\`: ${NOT_EDITABLE_DESCRIPTION}.`),
    ApiRateLimitResponse(USERS_WRITE_RATE_LIMIT_DESCRIPTION),
    ApiErrorResponse(503, unavailableDescription('the user database')),
  );

/** The answers both `email-change` and `email-change/resend` share. */
const ApiEmailChangeSendResponses = (
  badRequest: string,
  conflict: string,
  rateLimit: string,
) =>
  applyDecorators(
    ApiAcceptedResponse({
      type: EmailChangeAcceptedDto,
      description:
        'The code or link is sent to the new address. No email, code or ' +
        'token in the body.',
    }),
    ApiProtectedWrite({ permissionDenied: SELF_ONLY_FORBIDDEN_DESCRIPTION }),
    ApiErrorResponse(401, EMAIL_CHANGE_SESSION_DESCRIPTION),
    ApiErrorResponse(400, `${BAD_USER_ID_DESCRIPTION} Or ${badRequest}`),
    ApiErrorResponse(409, conflict),
    ApiErrorResponse(415, JSON_ONLY_DESCRIPTION),
    ApiRateLimitResponse(rateLimit),
    ApiResponse({
      status: 503,
      type: EmailChangeUnavailableErrorDto,
      description: EMAIL_CHANGE_UNAVAILABLE_DESCRIPTION,
    }),
  );

const EMAIL_SEND_RATE_LIMIT_DESCRIPTION =
  'inside the 60-second pause after the last email (`retryAfterSeconds` ' +
  'is the rest of it), or more than 5 emails this hour for this user, ' +
  'start and resend together (plus the global per-IP limit).';

/** `POST /users/{userId}/email-change`. */
export const ApiStartEmailChangeDocs = () =>
  applyDecorators(
    ApiBody({ type: StartEmailChangeDto }),
    ApiEmailChangeSendResponses(
      '`bad_request`: the body is not a JSON object, repeats a key, has an ' +
        'unknown field, or `newEmail` is not a valid email.',
      '`conflict`: `newEmail` is your current address or is taken.',
      EMAIL_SEND_RATE_LIMIT_DESCRIPTION,
    ),
  );

/** `POST /users/{userId}/email-change/resend`. */
export const ApiResendEmailChangeDocs = () =>
  applyDecorators(
    ApiBody({ type: ResendEmailChangeDto }),
    ApiEmailChangeSendResponses(
      '`bad_request`: a bad body, or the challenge is unknown, not yours, ' +
        'replaced, confirmed or cancelled because you stopped being active.',
      '`conflict`: the change was cancelled (an admin changed the email, or ' +
        'the address was taken first).',
      `${EMAIL_SEND_RATE_LIMIT_DESCRIPTION} Or the challenge is used up ` +
        'by wrong codes, without `retryAfterSeconds`: start a new email ' +
        'change.',
    ),
  );

/** `POST /users/{userId}/email-change/confirm`: `{challengeId, code}` or `{token}`. */
export const ApiConfirmEmailChangeDocs = () =>
  applyDecorators(
    ApiBody({
      description:
        'Exactly one form: `{challengeId, code}` (OTP) or `{token}` (magic ' +
        'link). Mixing them, or any other field, is a 400.',
      schema: {
        oneOf: [
          {
            title: 'OTP',
            type: 'object',
            required: ['challengeId', 'code'],
            additionalProperties: false,
            properties: {
              challengeId: {
                type: 'string',
                format: 'uuid',
                description: 'From the 202 of `email-change`.',
              },
              code: {
                type: 'string',
                pattern: '^\\d{6}$',
                example: '123456',
                description: 'The 6-digit code from the email.',
              },
            },
          },
          {
            title: 'Magic link',
            type: 'object',
            required: ['token'],
            additionalProperties: false,
            properties: {
              token: {
                type: 'string',
                minLength: 1,
                maxLength: 128,
                pattern: '^[A-Za-z0-9_.-]+$',
                description:
                  '`challengeId.secret` from the link fragment (after `#`).',
              },
            },
          },
        ],
      },
    }),
    ApiOkResponse({
      type: UserProfileResponse,
      description: 'The email is changed; the safe profile with the new one.',
    }),
    ApiProtectedWrite({ permissionDenied: SELF_ONLY_FORBIDDEN_DESCRIPTION }),
    ApiErrorResponse(
      401,
      `${EMAIL_CHANGE_SESSION_DESCRIPTION} The challenge is then cancelled.`,
    ),
    ApiErrorResponse(
      400,
      `${BAD_USER_ID_DESCRIPTION} Or \`bad_request\`: a bad body; the challenge is ` +
        'unknown, not yours, of the other method, expired (10 minutes from ' +
        'the last email), replaced or already used; or the code is wrong ' +
        '(the fifth wrong code too).',
    ),
    ApiErrorResponse(
      409,
      '`conflict`: the address was taken first, or an admin cancelled the ' +
        'change.',
    ),
    ApiErrorResponse(415, JSON_ONLY_DESCRIPTION),
    ApiRateLimitResponse(
      'the challenge is used up after 5 wrong codes, without ' +
        '`retryAfterSeconds`: start a new email change (plus the global ' +
        'per-IP limit).',
    ),
    ApiErrorResponse(
      503,
      `${AUTHORIZATION_UNAVAILABLE_DESCRIPTION} Or \`service_unavailable\`: ` +
        'nothing was committed; the challenge is untouched, retry later.',
    ),
  );

// ---------------------------------------------------------------------------
// Deleting a user (1.6). The route-level 400, 401, 403, 429 and 503 replace
// the controller's read texts. None of these routes uses the per-user read
// or write limits: only their own limits and the global per-IP one.
// ---------------------------------------------------------------------------

const DELETE_PERMISSION_DENIED_DESCRIPTION =
  '`permission_denied`: the user lacks `users@delete`. Returned before any ' +
  'lookup, so it never reveals whether the user exists.';

/** The 403 of a Self-only deletion route. */
const SELF_DELETION_FORBIDDEN_DESCRIPTION =
  `${DELETE_PERMISSION_DENIED_DESCRIPTION} Or \`ownership_denied\`: ` +
  '`userId` is not your own id, whatever your rights (an admin deletes ' +
  'someone else with `DELETE /users/{userId}`). Checked before any lookup.';

/** 401 of the Self deletion routes: also when the user stopped being active. */
const DELETION_SESSION_DESCRIPTION =
  `${INVALID_SESSION_DESCRIPTION} Also returned when the user stopped ` +
  'being `active` after the access check.';

const DELETION_JOB_EXISTS_DESCRIPTION =
  '`conflict`: you already have a deletion job; no email is sent. Race ' +
  'only: a user with a job is `deleting`, so the access check answers 401 ' +
  'first.';

const KEY_CHECKED_EARLY = 'Checked right after `userId`, before the session.';

const IDEMPOTENCY_KEY_FORMAT_DESCRIPTION =
  `\`bad_request\`: \`${IDEMPOTENCY_KEY_HEADER}\` is missing, repeated or not ` +
  `32 lowercase hex characters. ${KEY_CHECKED_EARLY}`;

/** The admin `DELETE`, where the header may be missing. */
const OPTIONAL_IDEMPOTENCY_KEY_FORMAT_DESCRIPTION =
  `\`bad_request\`: \`${IDEMPOTENCY_KEY_HEADER}\` was sent but is empty, ` +
  `repeated or not 32 lowercase hex characters. ${KEY_CHECKED_EARLY}`;

const KEY_CONFLICT_DESCRIPTION =
  `\`conflict\`: the \`${IDEMPOTENCY_KEY_HEADER}\` is already the \`jobId\` of ` +
  "another user's deletion";

const LAST_RBAC_MANAGER_DESCRIPTION =
  'the deletion would leave no `active` holder of `rbac@manage` (nothing ' +
  'is changed)';

const DELETION_UNAVAILABLE_DESCRIPTION =
  `${AUTHORIZATION_UNAVAILABLE_DESCRIPTION} Or \`service_unavailable\`: ` +
  'nothing was committed (the database is down), a module that stores ' +
  'user data has no registered eraser, or the user is `deleting` / ' +
  '`deleted` without a job (a consistency violation). Retry later with ' +
  `the same \`${IDEMPOTENCY_KEY_HEADER}\``;

/**
 * The header of both acceptance routes; its value becomes the `jobId`.
 * Required on `deletion-confirm`, optional on the admin `DELETE`.
 */
const ApiIdempotencyKeyHeader = ({ required }: { required: boolean }) =>
  ApiHeader({
    name: IDEMPOTENCY_KEY_HEADER,
    required,
    description:
      '32 lowercase hex characters from 16 random bytes, made by the ' +
      'client before the request. It becomes the `jobId`, so a lost 202 ' +
      'does not lose the receipt. ' +
      (required
        ? 'Retry with the same key.'
        : 'Without it the server generates the `jobId`; a retry then ' +
          'returns the same job.'),
    schema: { type: 'string', pattern: '^[0-9a-f]{32}$' },
  });

/** The answers both `deletion-challenge` and its `resend` share. */
const ApiDeletionChallengeSendResponses = (
  badRequest: string,
  conflict: string,
  rateLimit: string,
) =>
  applyDecorators(
    ApiAcceptedResponse({
      type: DeletionChallengeAcceptedDto,
      description:
        'The code or link is sent to your current address. No email, code ' +
        'or token in the body.',
    }),
    ApiProtectedWrite({
      permissionDenied: SELF_DELETION_FORBIDDEN_DESCRIPTION,
    }),
    ApiErrorResponse(401, DELETION_SESSION_DESCRIPTION),
    ApiErrorResponse(400, badRequest),
    ApiErrorResponse(409, conflict),
    ApiRateLimitResponse(rateLimit),
    ApiResponse({
      status: 503,
      type: DeletionChallengeUnavailableErrorDto,
      description:
        `${AUTHORIZATION_UNAVAILABLE_DESCRIPTION} Or \`service_unavailable\`: ` +
        'nothing was committed (the database is down; no email is sent), or ' +
        'the email could not be sent after the commit. In the second case ' +
        'the challenge stays valid and the body adds `confirmationRequired`, ' +
        '`method`, `challengeId` and `retryAfterSeconds`: resend after that ' +
        'wait.',
    }),
  );

const DELETION_EMAIL_RATE_LIMIT_DESCRIPTION =
  'inside the 60-second pause after the last email (`retryAfterSeconds` ' +
  'is the rest of it), or more than 5 deletion emails this hour for this ' +
  'user, start and resend together (plus the global per-IP limit).';

/** `POST /users/{userId}/deletion-challenge`: no body. */
export const ApiStartDeletionDocs = () =>
  ApiDeletionChallengeSendResponses(
    `${BAD_USER_ID_DESCRIPTION} There is no body; a sent one is ignored.`,
    DELETION_JOB_EXISTS_DESCRIPTION,
    DELETION_EMAIL_RATE_LIMIT_DESCRIPTION,
  );

/** `POST /users/{userId}/deletion-challenge/resend`. */
export const ApiResendDeletionDocs = () =>
  applyDecorators(
    ApiBody({ type: ResendDeletionChallengeDto }),
    ApiDeletionChallengeSendResponses(
      `${BAD_USER_ID_DESCRIPTION} Or \`bad_request\`: the body is not a JSON ` +
        'object, repeats a key or `challengeId` is not a UUID (an unknown ' +
        'field is ignored); or the challenge is unknown, not yours, replaced, ' +
        'confirmed or cancelled because you stopped being active.',
      `${DELETION_JOB_EXISTS_DESCRIPTION} (The challenge was consumed as ` +
        '`job_exists`.)',
      `${DELETION_EMAIL_RATE_LIMIT_DESCRIPTION} Or the challenge is used up ` +
        'by 5 wrong codes (`attempts_exhausted`), without ' +
        '`retryAfterSeconds`: start a new deletion challenge.',
    ),
    ApiErrorResponse(415, JSON_ONLY_DESCRIPTION),
  );

/**
 * `POST /users/{userId}/deletion-confirm`: the `Idempotency-Key` header and
 * `{challengeId, code}` or `{token}`.
 */
export const ApiConfirmDeletionDocs = () =>
  applyDecorators(
    ApiIdempotencyKeyHeader({ required: true }),
    ApiBody({
      description:
        'Exactly one form: `{challengeId, code}` (OTP) or `{token}` (magic ' +
        'link). Mixing them is a 400; any other field is ignored.',
      schema: {
        oneOf: [
          {
            title: 'OTP',
            type: 'object',
            required: ['challengeId', 'code'],
            properties: {
              challengeId: {
                type: 'string',
                format: 'uuid',
                description: 'From the 202 of `deletion-challenge`.',
              },
              code: {
                type: 'string',
                pattern: '^\\d{6}$',
                example: '123456',
                description: 'The 6-digit code from the email.',
              },
            },
          },
          {
            title: 'Magic link',
            type: 'object',
            required: ['token'],
            properties: {
              token: {
                type: 'string',
                minLength: 1,
                maxLength: 128,
                pattern: '^[A-Za-z0-9_.-]+$',
                description:
                  '`challengeId.secret` from the link fragment (after `#`).',
              },
            },
          },
        ],
      },
    }),
    ApiAcceptedResponse({
      type: DeletionAcceptedDto,
      description:
        'Deletion accepted: you are `deleting` at once and the access and ' +
        'refresh cookies are expired. `jobId` is your `Idempotency-Key`. A ' +
        'retry with the same key returns the same job with its current ' +
        'status, without a session (that check runs before the cookie). ' +
        'If you already had a job, that job is returned.',
    }),
    ApiProtectedWrite({
      permissionDenied: SELF_DELETION_FORBIDDEN_DESCRIPTION,
    }),
    ApiErrorResponse(
      401,
      `${DELETION_SESSION_DESCRIPTION} The challenge is then consumed as ` +
        '`user_inactive`. Not returned for a retry with a key that is ' +
        'already your job: that one needs no session.',
    ),
    ApiErrorResponse(
      400,
      `${BAD_USER_ID_DESCRIPTION} Or ${IDEMPOTENCY_KEY_FORMAT_DESCRIPTION} ` +
        'Or `bad_request`: a bad body; the challenge is unknown, not yours, ' +
        'of the other method, expired (10 minutes from the last email), ' +
        'replaced, confirmed or consumed as `user_inactive`; or the code or ' +
        'link is wrong (the fifth wrong code too, which uses the challenge ' +
        'up).',
    ),
    ApiErrorResponse(
      409,
      `${KEY_CONFLICT_DESCRIPTION}, or ${LAST_RBAC_MANAGER_DESCRIPTION}; the ` +
        'challenge stays usable.',
    ),
    ApiErrorResponse(415, JSON_ONLY_DESCRIPTION),
    ApiRateLimitResponse(
      'the challenge is used up after 5 wrong codes (`attempts_exhausted`), ' +
        'without `retryAfterSeconds`: start a new deletion challenge (plus ' +
        'the global per-IP limit).',
    ),
    ApiErrorResponse(
      503,
      `${DELETION_UNAVAILABLE_DESCRIPTION}. You stay \`active\` and the ` +
        'challenge stays usable.',
    ),
  );

/** `DELETE /users/{userId}`: the optional `Idempotency-Key`, no body. */
export const ApiAdminDeleteUserDocs = () =>
  applyDecorators(
    ApiIdempotencyKeyHeader({ required: false }),
    ApiAcceptedResponse({
      type: DeletionAcceptedDto,
      description:
        'Deletion accepted: the target is `deleting` at once. If the target ' +
        'already has a job, that job is returned (a `failed` one is queued ' +
        'again). No email challenge is created.',
    }),
    ApiProtectedWrite({
      permissionDenied:
        `${DELETE_PERMISSION_DENIED_DESCRIPTION} Or ` +
        '`self_confirmation_required`: `userId` is your own id; delete your ' +
        'own account with `deletion-challenge` and `deletion-confirm`.',
      ownership: true,
    }),
    ApiErrorResponse(
      400,
      `${BAD_USER_ID_DESCRIPTION} Or ` +
        OPTIONAL_IDEMPOTENCY_KEY_FORMAT_DESCRIPTION,
    ),
    ApiErrorResponse(
      404,
      `${NOT_FOUND_AFTER_RIGHTS_DESCRIPTION} (both \`users@delete\` and ` +
        '`users@delete_any`).',
    ),
    ApiErrorResponse(
      409,
      `${KEY_CONFLICT_DESCRIPTION}, or ${LAST_RBAC_MANAGER_DESCRIPTION}.`,
    ),
    ApiRateLimitResponse('too many requests from this IP.'),
    ApiErrorResponse(
      503,
      `${DELETION_UNAVAILABLE_DESCRIPTION}, or without one.`,
    ),
  );

/**
 * `GET /users/{userId}/deletion-status`: two branches. With
 * `Deletion-Receipt` the cookie is not read, so the security also lists
 * the empty requirement `{}` (no auth).
 */
export const ApiDeletionStatusDocs = () =>
  applyDecorators(
    // Added to the controller's `access_token`: either one, or none.
    ApiSecurity({}),
    ApiHeader({
      name: DELETION_RECEIPT_HEADER,
      required: false,
      description:
        'Self branch: the `jobId` from the 202, 32 lowercase hex ' +
        'characters. When it is sent, no session is needed and the ' +
        '`access_token` cookie is not read, even if it is sent too. ' +
        'Without it, the Admin branch runs.',
      schema: { type: 'string', pattern: '^[0-9a-f]{32}$' },
    }),
    ApiOkResponse({
      type: DeletionStatusDto,
      description:
        'The state of the job. `finishedAt` is set only for `succeeded`. ' +
        'Only reads: it never starts or retries a job.',
    }),
    ApiErrorResponse(400, BAD_USER_ID_DESCRIPTION),
    ApiErrorResponse(
      401,
      `Admin branch only (no \`${DELETION_RECEIPT_HEADER}\`). ` +
        INVALID_SESSION_DESCRIPTION,
    ),
    ApiErrorResponse(
      403,
      `Admin branch only. ${DELETE_PERMISSION_DENIED_DESCRIPTION} Or ` +
        '`permission_denied`: `userId` is your own id (send the ' +
        `\`${DELETION_RECEIPT_HEADER}\` instead). Or \`ownership_denied\`: ` +
        'the user lacks `users@delete_any`. Checked before any lookup.',
    ),
    ApiErrorResponse(
      404,
      `\`not_found\`: Self branch: the \`${DELETION_RECEIPT_HEADER}\` is ` +
        "malformed, unknown, or another user's job (one answer for all). " +
        'Admin branch, after both rights: the user or their job does not ' +
        'exist.',
    ),
    ApiRateLimitResponse(
      'more than 60 requests a minute from this IP, both branches ' +
        'together, checked before the receipt or job lookup (instead of ' +
        'the global per-IP limit).',
    ),
    ApiErrorResponse(
      503,
      `\`service_unavailable\`: the database could not be read. Or, Admin ` +
        `branch only, ${AUTHORIZATION_UNAVAILABLE_DESCRIPTION}`,
    ),
  );

// ---------------------------------------------------------------------------
// The administrative user list (1.7): `GET /admin/users`.
// ---------------------------------------------------------------------------

const LIST_PERMISSION_DENIED_DESCRIPTION =
  '`permission_denied`: the user lacks `users@list`. Returned before the ' +
  'query is validated and before any user is read.';

const LIST_DATE_TIME_RULE =
  'UTC only (`Z`, no offset), at most 6 fraction digits, e.g. ' +
  '`2026-01-31T00:00:00Z`.';

const backticked = (values: readonly string[]) =>
  values.map((value) => `\`${value}\``).join(', ');

/**
 * `GET /admin/users`: the cookie, the query parameters (the only ones
 * accepted), the page and every answer. The 400 comes after 401, 403 and
 * 429: the query pipe runs after every guard.
 */
export const ApiUsersListDocs = () =>
  applyDecorators(
    ApiTags('Users'),
    ApiProtected({ permissionDenied: LIST_PERMISSION_DENIED_DESCRIPTION }),
    ApiQuery({
      name: 'cursor',
      required: false,
      description:
        'The `nextCursor` of the previous page, as returned. Omit it for the ' +
        'first page. Must come with the same filters, sort and `limit`.',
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
        maximum: USER_LIST_MAX_LIMIT,
        default: USER_LIST_DEFAULT_LIMIT,
      },
    }),
    ApiQuery({
      name: 'searchBy',
      required: false,
      description:
        'The one field to search; requires `q`, not allowed with `search`. ' +
        '`id` is an exact match, ' +
        '`email` and `displayName` a case-insensitive prefix match.',
      schema: { type: 'string', enum: [...USER_LIST_SEARCH_BY_VALUES] },
    }),
    ApiQuery({
      name: 'q',
      required: false,
      description:
        'The search value; requires `searchBy`. `id`: 1–128 ASCII letters, ' +
        'digits, `_` or `-`. `email`: ' +
        `${USER_LIST_SEARCH_MIN_LENGTH}–${EMAIL_MAX_LENGTH} visible ASCII ` +
        'characters after trimming and lower-casing. `displayName`: ' +
        `${USER_LIST_SEARCH_MIN_LENGTH}–${USER_LIST_NAME_SEARCH_MAX_LENGTH} ` +
        'characters after normalization, no control characters. `%` and `_` ' +
        'are literal, not wildcards.',
      schema: { type: 'string', minLength: 1 },
    }),
    ApiQuery({
      name: 'search',
      required: false,
      description:
        'Users whose `email` or `displayName` contains this text, ' +
        'case-insensitive. Not allowed with `searchBy` or `q`. ' +
        `${USER_LIST_SEARCH_MIN_LENGTH}–${EMAIL_MAX_LENGTH} characters after ` +
        'trimming, no control characters. `%` and `_` are literal, not ' +
        'wildcards.',
      schema: { type: 'string', minLength: USER_LIST_SEARCH_MIN_LENGTH },
    }),
    ApiQuery({
      name: 'status',
      required: false,
      description: 'Only users with this status. All statuses when omitted.',
      schema: { type: 'string', enum: Object.values(UserStatus) },
    }),
    ApiQuery({
      name: 'created_after',
      required: false,
      description: `Inclusive lower bound of \`createdAt\`. ${LIST_DATE_TIME_RULE}`,
      schema: { type: 'string', format: 'date-time' },
    }),
    ApiQuery({
      name: 'created_before',
      required: false,
      description:
        'Exclusive upper bound of `createdAt`; must be after ' +
        `\`created_after\`. ${LIST_DATE_TIME_RULE}`,
      schema: { type: 'string', format: 'date-time' },
    }),
    ApiQuery({
      name: 'sort',
      required: false,
      description:
        'Sort key; ties are broken by the other one (`createdAt` + `id` ' +
        'or `id` + `createdAt`).',
      schema: {
        type: 'string',
        enum: [...USER_LIST_SORT_VALUES],
        default: 'createdAt',
      },
    }),
    ApiQuery({
      name: 'order',
      required: false,
      schema: {
        type: 'string',
        enum: [...USER_LIST_ORDER_VALUES],
        default: 'desc',
      },
    }),
    ApiOkResponse({
      type: UserListPageResponse,
      description:
        'One page of safe profiles. Users created after the first page are ' +
        'not included while paging with its cursor.',
    }),
    ApiErrorResponse(
      400,
      '`bad_request`: an unknown or repeated parameter, an empty `cursor`, ' +
        `\`limit\` outside 1–${USER_LIST_MAX_LIMIT}, \`searchBy\` without ` +
        '`q` (or the reverse), `q` or `search` breaking its rule, `search` ' +
        'together with `searchBy` or `q`, a date that is not UTC, ' +
        '`created_after` not before `created_before`, or a value ' +
        `outside the enums (${backticked(USER_LIST_SEARCH_BY_VALUES)}; ` +
        `${backticked(Object.values(UserStatus))}; ` +
        `${backticked(USER_LIST_SORT_VALUES)}; ` +
        `${backticked(USER_LIST_ORDER_VALUES)}). Or \`invalid_cursor\`: the ` +
        'cursor is malformed, tampered with, expired or made for another ' +
        'query (one answer for all). Checked after the rights.',
    ),
    // Replaces the generic per-IP 429 from `ApiProtected`.
    ApiRateLimitResponse(
      'more than 60 requests a minute by this user or 120 from this IP ' +
        '(instead of the global per-IP limit). 401 and 403 are not counted.',
    ),
    ApiErrorResponse(
      503,
      `${AUTHORIZATION_UNAVAILABLE_DESCRIPTION} Or \`service_unavailable\`: ` +
        'the user database could not be read or the query timed out, or ' +
        'the cursor signing key is not ready. Never a partial page. Retry ' +
        'later.',
    ),
  );
