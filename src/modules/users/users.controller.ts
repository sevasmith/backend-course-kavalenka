import { Controller, Get, NotFoundException, Param } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { RbacOwnershipService } from '@/modules/rbac/rbac-ownership.service';
import { ActorUserId, RequirePermission } from '@/modules/rbac/rbac.decorators';
import {
  toUserProfileResponse,
  UserProfileResponse,
} from './dto/user-profile.dto';
import { ParseUserIdPipe } from './parse-user-id.pipe';
import { UsersService } from './users.service';

/**
 * Reading user data (1.4).
 *
 * The order of checks is the point of this controller:
 * 1. `AccessCheckGuard`: a valid access token of an `active` user, or 401.
 * 2. `RbacGuard`: the base pair `users@read`, or 403 `permission_denied`.
 * 3. `ParseUserIdPipe`: the `userId` format, or 400.
 * 4. Own id, or `users@read_any`, or 403 `ownership_denied`.
 * 5. Only now the database lookup: 404 or 200.
 *
 * Steps 1–4 never touch the target user, so a caller without rights gets the
 * same 403 for an existing id and a made-up one and can't probe who exists.
 */
@Controller('users')
export class UsersController {
  private readonly publicApiBaseUrl: string;

  constructor(
    private readonly usersService: UsersService,
    private readonly ownership: RbacOwnershipService,
    configService: ConfigService,
  ) {
    this.publicApiBaseUrl = configService.get('PUBLIC_API_BASE_URL');
  }

  @Get(':userId')
  @RequirePermission('users', 'read')
  async findOne(
    @ActorUserId() actorUserId: string,
    @Param('userId', ParseUserIdPipe) userId: string,
  ): Promise<UserProfileResponse> {
    await this.ownership.assertOwnerOrAny({
      actorUserId,
      ownerId: userId,
      permission: 'users',
      anyAction: 'read_any',
      operation: 'UsersController.findOne',
    });

    // A DB failure is already a 503 inside the service.
    const user = await this.usersService.findProfileById(userId);
    if (!user) {
      throw new NotFoundException(
        apiError(ErrorCode.NOT_FOUND, 'User not found'),
      );
    }

    return toUserProfileResponse(user, this.publicApiBaseUrl);
  }
}
