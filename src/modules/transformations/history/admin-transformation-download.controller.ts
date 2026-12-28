import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Res,
  type StreamableFile,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { ParamFormatPipe } from '@/core/http/param-format.pipe';
import { RequirePermission } from '@/modules/rbac/rbac.decorators';
import { USER_ID_PATTERN } from '@/modules/users/user-id';
import { UsersService } from '@/modules/users/users.service';
import { TRANSFORMATION_ID_PATTERN } from '../transformation-id';
import { convertedFileResponse } from '../transformed-file-response';
import { ApiAdminTransformationDownloadDocs } from './transformation-download-api-docs';
import { TransformationDownloadAudit } from './transformation-download-audit.interceptor';
import { TransformationDownloadService } from './transformation-download.service';

/**
 * Downloading a saved result of a specified user (theory 2.4 §1.3.3,
 * `GET /admin/users/{userId}/transformations/history/{itemId}/download`).
 *
 * The order of checks:
 * 1. `AccessCheckGuard`: access cookie and an `active` actor, or 401.
 * 2. `RbacGuard`: `transformations@download_any`, or 403
 *    `permission_denied`. The own `download` right is not enough, even for
 *    the actor's own id.
 * 3. `ParamFormatPipe`: the `userId` and `itemId` formats, or 400.
 * 4. Only now the target lookup: 404 when there is no such user.
 * 5. The same service as Self, with the target as owner. An item of a third
 *    user is therefore a 404, not a file under the wrong user's URL.
 *
 * Steps 1–3 never touch the target, so a caller without the right gets the
 * same 403 for an existing id and a made-up one and can't probe who exists.
 *
 * "Found" means the row is in `users`, whatever its status, as in the 2.3
 * admin history. A `deleted` user has no transformations left, so any item
 * of theirs is a 404 anyway.
 */
@Controller('admin/users')
export class AdminTransformationDownloadController {
  constructor(
    private readonly users: UsersService,
    private readonly downloads: TransformationDownloadService,
  ) {}

  @Get(':userId/transformations/history/:itemId/download')
  @RequirePermission('transformations', 'download_any')
  @TransformationDownloadAudit('admin')
  @ApiAdminTransformationDownloadDocs()
  async downloadOfUser(
    @Param('userId', new ParamFormatPipe(USER_ID_PATTERN)) userId: string,
    @Param('itemId', new ParamFormatPipe(TRANSFORMATION_ID_PATTERN))
    itemId: string,
    // `passthrough`: Nest still sends the returned file itself.
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    // A database failure is already a 503 inside the service.
    if (!(await this.users.existsById(userId))) {
      throw new NotFoundException(
        apiError(ErrorCode.NOT_FOUND, 'User not found'),
      );
    }

    return convertedFileResponse(
      reply,
      await this.downloads.open(userId, itemId),
    );
  }
}
