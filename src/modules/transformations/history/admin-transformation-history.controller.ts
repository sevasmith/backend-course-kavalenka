import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
} from '@nestjs/common';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { ParamFormatPipe } from '@/core/http/param-format.pipe';
import { RequirePermission } from '@/modules/rbac/rbac.decorators';
import { USER_ID_PATTERN } from '@/modules/users/user-id';
import { UsersService } from '@/modules/users/users.service';
import { ApiAdminTransformationHistoryDocs } from './transformation-history-api-docs';
import { TransformationHistoryAudit } from './transformation-history-audit.interceptor';
import type { TransformationHistoryPage } from './transformation-history-item';
import { TransformationHistoryThrottle } from './transformation-history-throttle.guard';
import { TransformationHistoryParamsPipe } from './transformation-history-params';
import type { TransformationHistoryParams } from './transformation-history-params';
import { TransformationHistoryService } from './transformation-history.service';

/**
 * The history of a specified user (theory 2.3 §1.3.3,
 * `GET /admin/users/{userId}/transformations/history`).
 *
 * The order of checks is the point of this route:
 * 1. `AccessCheckGuard`: access cookie and an `active` actor, or 401.
 * 2. `RbacGuard`: `transformations@history_any`, or 403
 *    `permission_denied`.
 * 3. `TransformationHistoryThrottleGuard`: 60 per actor a minute, shared
 *    with the Self route (429).
 * 4. The pipes, both 400: `ParamFormatPipe` for the `userId` format (the
 *    1.4 one) and `TransformationHistoryParamsPipe` with the same query
 *    rules as Self.
 * 5. Only now the target lookup: 404 when there is no such user.
 * 6. The same service, cursor and page as Self, with the target as owner.
 *
 * `TransformationHistoryAuditInterceptor` wraps steps 4–6 and writes one
 * audit line with the outcome and, since the right was granted, the
 * `targetUserId` (theory 2.3 §1.5).
 *
 * Steps 1–4 never touch the target, so a caller without the right gets the
 * same 403 for an existing id and a made-up one and can't probe who exists.
 *
 * "Found" means the row is in `users`, whatever its status, as in
 * `GET /users/{userId}` (1.4): a `deleted` user gets 200 with an empty
 * page, because their transformations were erased (plan 2.3, Note 2).
 *
 * In the history module, not next to `AdminUsersController`: the route
 * shares nothing with the user list and everything with Self history.
 */
@Controller('admin/users')
export class AdminTransformationHistoryController {
  constructor(
    private readonly users: UsersService,
    private readonly history: TransformationHistoryService,
  ) {}

  /** `{ items, nextCursor }` of the target user, newest first. */
  @Get(':userId/transformations/history')
  @RequirePermission('transformations', 'history_any')
  @TransformationHistoryThrottle()
  @TransformationHistoryAudit('admin')
  @ApiAdminTransformationHistoryDocs()
  async userHistory(
    @Param('userId', new ParamFormatPipe(USER_ID_PATTERN)) userId: string,
    @Query(TransformationHistoryParamsPipe)
    params: TransformationHistoryParams,
  ): Promise<TransformationHistoryPage> {
    // A database failure is already a 503 inside the service.
    if (!(await this.users.existsById(userId))) {
      throw new NotFoundException(
        apiError(ErrorCode.NOT_FOUND, 'User not found'),
      );
    }

    return this.history.readPage(userId, params);
  }
}
