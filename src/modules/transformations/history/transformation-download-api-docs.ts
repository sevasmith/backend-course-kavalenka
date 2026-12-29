import { applyDecorators } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';

import {
  ApiErrorResponse,
  ApiProtected,
  AUTHORIZATION_UNAVAILABLE_DESCRIPTION,
} from '@/core/http/openapi';
import { USER_ID_FORMAT_DESCRIPTION } from '@/modules/users/users-api-docs';
import { IMAGE_OUTPUT } from '../image/image-output';
import { TEXT_OUTPUT } from '../text/text-transformers';
import { ApiConvertedFileResponse } from '../transformations-api-docs';
import { ApiTargetUserIdParam, TAG } from './transformation-history-api-docs';

const ApiItemIdParam = () =>
  ApiParam({
    name: 'itemId',
    description:
      'The `id` of the history item, also sent as `X-Transformation-Id` ' +
      'when the file was converted.',
    schema: { type: 'string', format: 'uuid' },
  });

const BAD_ITEM_ID_DESCRIPTION =
  '`bad_request`: `itemId` is not a UUID. Checked after the rights.';

const NO_SAVED_FILE_DESCRIPTION =
  'the item does not exist or belongs to another user, its result was not ' +
  'saved, saving failed, or the saved file has expired';

/** The 503 causes after the rights; `extra` adds the route's own. */
const unavailableDescription = (extra: string[] = []) =>
  `${AUTHORIZATION_UNAVAILABLE_DESCRIPTION} Or \`service_unavailable\`: ` +
  [
    ...extra,
    'the history database could not be read',
    'the storage is unavailable',
    'the saved file is missing from the storage or damaged',
  ].join(', or ') +
  '.';

/** The 200, 409 and `itemId`, the same for Self and Admin. */
const ApiSavedFile = () =>
  applyDecorators(
    ApiTags(TAG),
    ApiItemIdParam(),
    ApiConvertedFileResponse({
      description:
        'The saved file, streamed through the API as an attachment. The ' +
        "`Content-Type` and the extension follow the item's `targetFormat`.",
      // The same two maps the download service takes the type from.
      contentTypes: Object.values({ ...TEXT_OUTPUT, ...IMAGE_OUTPUT }).map(
        ({ contentType }) => contentType,
      ),
      exampleFileName: `converted.${TEXT_OUTPUT.json.extension}`,
    }),
    ApiErrorResponse(
      409,
      '`file_not_ready`: the file is still being saved (`storageStatus` is ' +
        '`pending`). Retry when the history shows `available`.',
    ),
  );

/**
 * OpenAPI for `GET /api/transformations/history/{itemId}/download` (theory
 * 2.4 §1.3.2). The 429 is the global per-IP one from `ApiProtected`: the
 * route has no limit of its own (plan Note 6).
 */
export const ApiTransformationDownloadDocs = () =>
  applyDecorators(
    ApiOperation({
      summary: 'Download your own saved transformation result',
      description:
        'Needs `transformations@download`, checked before any lookup. ' +
        'Works for a transformation made with `save=true` once its ' +
        '`storageStatus` is `available`, until `fileExpiresAt`.',
    }),
    ApiProtected({
      permissionDenied:
        '`permission_denied`: the user lacks `transformations@download`. ' +
        'Returned before the item is looked up, whether it exists or not.',
    }),
    ApiSavedFile(),
    ApiErrorResponse(400, BAD_ITEM_ID_DESCRIPTION),
    ApiErrorResponse(
      404,
      `\`not_found\`: ${NO_SAVED_FILE_DESCRIPTION}. One answer for all, so ` +
        "it never reveals another user's item.",
    ),
    // Replaces the 503 from `ApiProtected`, which has only the first cause.
    ApiErrorResponse(503, unavailableDescription()),
  );

/**
 * OpenAPI for
 * `GET /admin/users/{userId}/transformations/history/{itemId}/download`
 * (theory 2.4 §1.3.3): the Self docs plus the `userId` parameter, its 400
 * and the target user in the 404 and 503.
 */
export const ApiAdminTransformationDownloadDocs = () =>
  applyDecorators(
    ApiOperation({
      summary: "Download a user's saved transformation result",
      description:
        'Needs `transformations@download_any`, checked before the user is ' +
        'looked up, so a 403 never says whether the user exists. ' +
        '`transformations@download` is not enough, even for your own id. ' +
        'The file and the other rules are the same as for your own download.',
    }),
    ApiProtected({
      permissionDenied:
        '`permission_denied`: the user lacks `transformations@download_any`. ' +
        'Returned before the target user is looked up, whether they exist ' +
        'or not.',
    }),
    ApiTargetUserIdParam(),
    ApiSavedFile(),
    ApiErrorResponse(
      400,
      `${USER_ID_FORMAT_DESCRIPTION} Or ${BAD_ITEM_ID_DESCRIPTION}`,
    ),
    ApiErrorResponse(
      404,
      '`not_found`: the target user does not exist, or ' +
        `${NO_SAVED_FILE_DESCRIPTION}. Returned only after the rights checks.`,
    ),
    ApiErrorResponse(
      503,
      unavailableDescription(['the target user could not be looked up']),
    ),
  );
