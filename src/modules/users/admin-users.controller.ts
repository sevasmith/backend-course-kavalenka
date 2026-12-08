import { Controller, Get, Query } from '@nestjs/common';

import { RequirePermission } from '@/modules/rbac/rbac.decorators';
import { UserListParamsPipe } from './user-list-params';
import type { UserListParams } from './user-list-params';
import { UserListPage, UserListService } from './user-list.service';

/**
 * The administrative user list (theory 1.7, `GET /admin/users`).
 *
 * The order of checks comes from Nest itself: guards always run before
 * pipes, and pipes before the handler.
 * 1. Global guards: `AccessCheckGuard` (access cookie, `active` actor,
 *    otherwise 401), then `RbacGuard` with `users@list` (otherwise 403).
 * 2. `UserListParamsPipe`: the query whitelist and the per-field rules
 *    (400). It runs only after the right passed, so a caller without
 *    `users@list` learns nothing, not even which parameters are valid.
 * 3. `UserListService.readPage`: the cursor, then the database.
 *
 * Its own controller, not a route in `UsersController`: the path is under
 * `/admin`, and the list has nothing in common with the `:userId` routes.
 */
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly userListService: UserListService) {}

  /** `{ items, nextCursor }`; no `totalCount` (see `UserListPage`). */
  @Get()
  @RequirePermission('users', 'list')
  list(
    @Query(UserListParamsPipe) params: UserListParams,
  ): Promise<UserListPage> {
    return this.userListService.readPage(params);
  }
}
