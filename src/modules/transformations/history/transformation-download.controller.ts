import {
  Controller,
  Get,
  Param,
  Res,
  type StreamableFile,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { ParamFormat } from '@/core/http/param-format.guard';
import { ActorUserId, RequirePermission } from '@/modules/rbac/rbac.decorators';
import { TRANSFORMATION_ID_PATTERN } from '../transformation-id';
import { convertedFileResponse } from '../transformed-file-response';
import { ApiTransformationDownloadDocs } from './transformation-download-api-docs';
import { TransformationDownloadAudit } from './transformation-download-audit.interceptor';
import { TransformationDownloadService } from './transformation-download.service';

/**
 * Downloading the caller's own saved result (theory 2.4 §1.3.2,
 * `GET /api/transformations/history/{itemId}/download`; mounted without
 * `/api`, like the history).
 *
 * The order of checks:
 * 1. `ParamFormatGuard`: `itemId` is a UUID, or 400.
 * 2. `AccessCheckGuard`: access cookie and an `active` actor, or 401.
 * 3. `RbacGuard`: `transformations@download`, or 403 `permission_denied`.
 * 4. Only now `TransformationDownloadService.open`: the row (404, 409),
 *    then the file (503).
 *
 * The owner is always the verified `sub` (`@ActorUserId()`), never a client
 * value, so another user's item is the same 404 as a missing one.
 *
 * Not in `TransformationHistoryController`: the download has another right,
 * no query and no page, so the two would share only the path.
 */
@Controller('transformations')
export class TransformationDownloadController {
  constructor(private readonly downloads: TransformationDownloadService) {}

  @Get('history/:itemId/download')
  @ParamFormat({ itemId: TRANSFORMATION_ID_PATTERN })
  @RequirePermission('transformations', 'download')
  @TransformationDownloadAudit('self')
  @ApiTransformationDownloadDocs()
  async downloadOwn(
    @ActorUserId() actorUserId: string,
    @Param('itemId') itemId: string,
    // `passthrough`: Nest still sends the returned file itself.
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    return convertedFileResponse(
      reply,
      await this.downloads.open(actorUserId, itemId),
    );
  }
}
