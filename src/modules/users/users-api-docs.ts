import { applyDecorators } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBody,
  ApiConsumes,
  ApiExtraModels,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiParam,
  ApiResponse,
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
  EmailChangeAcceptedDto,
  EmailChangeUnavailableErrorDto,
  ResendEmailChangeDto,
  StartEmailChangeDto,
} from './dto/email-change.dto';
import { UPDATE_USER_FIELDS, UpdateUserDto } from './dto/update-user.dto';
import { UserProfileResponse } from './dto/user-profile.dto';
import { PHOTO_FIELD_NAME } from './photo-upload';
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
