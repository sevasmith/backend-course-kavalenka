import { Controller, Get, Query } from '@nestjs/common';

import { ActorUserId, RequirePermission } from '@/modules/rbac/rbac.decorators';
import { ApiTransformationHistoryDocs } from './transformation-history-api-docs';
import { TransformationHistoryAudit } from './transformation-history-audit.interceptor';
import type { TransformationHistoryPage } from './transformation-history-item';
import { TransformationHistoryThrottle } from './transformation-history-throttle.guard';
import { TransformationHistoryParamsPipe } from './transformation-history-params';
import type { TransformationHistoryParams } from './transformation-history-params';
import { TransformationHistoryService } from './transformation-history.service';

/**
 * The caller's own transformation history (theory 2.3 §1.3.2,
 * `GET /api/transformations/history`; mounted without `/api`, like
 * `/convert`).
 *
 * The order of checks comes from Nest: guards, then pipes, then the handler.
 * 1. Global guards: `AccessCheckGuard` (access cookie, `active` actor,
 *    otherwise 401), then `RbacGuard` with `transformations@history`
 *    (otherwise 403 `permission_denied`). Nothing is read before this.
 * 1a. `TransformationHistoryThrottleGuard`: 60 per actor a minute, shared
 *    with the admin route (429).
 * 2. `TransformationHistoryParamsPipe`: the query whitelist and the field
 *    rules (400). After the RBAC check, so a caller without the right
 *    learns nothing about the query. `userId` is not on the whitelist.
 * 3. `TransformationHistoryService.readPage`: the cursor (400
 *    `invalid_cursor`, 503 when the keys are not ready), then the database
 *    (503).
 *
 * `TransformationHistoryAuditInterceptor` wraps steps 2–3 and writes one
 * audit line with the outcome (theory 2.3 §1.5).
 *
 * The owner is always the verified `sub` (`@ActorUserId()`), never a
 * client value, so the query can only ever see the caller's own rows.
 */
@Controller('transformations')
export class TransformationHistoryController {
  constructor(private readonly history: TransformationHistoryService) {}

  /** `{ items, nextCursor }`, newest first. */
  @Get('history')
  @RequirePermission('transformations', 'history')
  @TransformationHistoryThrottle()
  @TransformationHistoryAudit('self')
  @ApiTransformationHistoryDocs()
  ownHistory(
    @ActorUserId() actorUserId: string,
    @Query(TransformationHistoryParamsPipe)
    params: TransformationHistoryParams,
  ): Promise<TransformationHistoryPage> {
    return this.history.readPage(actorUserId, params);
  }
}
