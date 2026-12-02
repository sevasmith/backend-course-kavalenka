import {
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { ParamFormat } from '@/core/http/param-format.guard';
import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import type { StorageAdapter } from '@/core/storage/storage.types';
import { RbacOwnershipService } from '@/modules/rbac/rbac-ownership.service';
import { ActorUserId, RequirePermission } from '@/modules/rbac/rbac.decorators';
import {
  hasServablePhoto,
  toUserProfileResponse,
  UserProfileResponse,
} from './dto/user-profile.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateUserBody } from './update-user-body';
import { USER_ID_PATTERN } from './user-id';
import {
  ApiUserPhotoResponses,
  ApiUserProfileErrors,
  ApiUsersRead,
} from './users-api-docs';
import { UsersReadUnavailableError } from './users-read-audit';
import { UsersReadAudit } from './users-read-audit.interceptor';
import { UsersReadThrottle } from './users-read-throttle.guard';
import { UsersService } from './users.service';

/** The one format the photo route serves (task.md: photos are stored as WebP). */
const PHOTO_CONTENT_TYPE = 'image/webp';

/**
 * Reading user data (1.4).
 *
 * The order of checks is the point of this controller:
 * 1. `ParamFormatGuard`: the `userId` format, or 400.
 * 2. `AccessCheckGuard`: a valid access token of an `active` user, or 401.
 * 3. `RbacGuard`: the base pair `users@read`, or 403 `permission_denied`.
 * 4. `UsersReadThrottleGuard`: the per-user limit (120/min own data,
 *    60/min someone else's), or 429 `rate_limit_exceeded`.
 * 5. Own id, or `users@read_any`, or 403 `ownership_denied`.
 * 6. Only now the database lookup: 404 or 200.
 *
 * Steps 1–5 never touch the target user, so a caller without rights gets the
 * same 403 for an existing id and a made-up one and can't probe who exists.
 *
 * Audit (theory 1.4 §1.5): `@UsersReadAudit()` logs the outcome of steps 5–6
 * as `users.read`; the guards log their own refusals.
 */
@Controller('users')
@ApiUsersRead()
@ParamFormat({ userId: USER_ID_PATTERN })
export class UsersController {
  private readonly publicApiBaseUrl: string;

  constructor(
    private readonly usersService: UsersService,
    private readonly ownership: RbacOwnershipService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    configService: ConfigService,
  ) {
    this.publicApiBaseUrl = configService.get('PUBLIC_API_BASE_URL');
  }

  @Get(':userId')
  @RequirePermission('users', 'read')
  @UsersReadThrottle()
  @UsersReadAudit('profile')
  @ApiOperation({
    summary: "Get a user's profile",
    description:
      "Own profile with `users@read`; someone else's also needs " +
      '`users@read_any`. Returns only the safe profile fields.',
  })
  @ApiOkResponse({ type: UserProfileResponse })
  @ApiUserProfileErrors()
  async findOne(
    @ActorUserId() actorUserId: string,
    @Param('userId') userId: string,
  ): Promise<UserProfileResponse> {
    await this.assertCanRead(actorUserId, userId, 'UsersController.findOne');

    // A DB failure is already a 503 inside the service.
    const user = await this.usersService.findProfileById(userId);
    if (!user) {
      throw userNotFound();
    }

    return toUserProfileResponse(user, this.publicApiBaseUrl);
  }

  /**
   * The photo bytes, streamed from storage through the API: the client never
   * sees a storage address. Same checks as the profile, then:
   * - no user, no key, or `deleting` / `deleted` → 404 without touching
   *   storage (the same rule as `photoUrl: null`);
   * - storage down, or no object under a key the DB has → 503: both are the
   *   server's problem, not the client's.
   *
   * The photo headers are set on the reply only on success. Not `@Header()`:
   * Nest sets those before the handler runs, so a 404 or 503 JSON body would
   * go out as `image/webp`.
   */
  @Get(':userId/photo')
  @RequirePermission('users', 'read')
  @UsersReadThrottle()
  @UsersReadAudit('photo')
  @ApiOperation({
    summary: "Get a user's photo",
    description:
      'Same rights as the profile. Streams the WebP; the storage address ' +
      'is never exposed.',
  })
  @ApiUserPhotoResponses()
  async findPhoto(
    @ActorUserId() actorUserId: string,
    @Param('userId') userId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    await this.assertCanRead(actorUserId, userId, 'UsersController.findPhoto');

    const user = await this.usersService.findPhotoRefById(userId);
    if (!user || !hasServablePhoto(user)) {
      throw userNotFound();
    }

    const result = await this.storage.read(user.photoKey);
    if (result.status !== 'found') {
      // `not_found` here means the DB has a key but storage has no object:
      // the row and the object disagree. Same 503 for the client; the audit
      // line tells it apart from an outage.
      throw new UsersReadUnavailableError(
        result.status === 'not_found' ? 'photo_object_missing' : 'storage',
        'User photo is temporarily unavailable',
      );
    }

    reply
      .header('Content-Type', PHOTO_CONTENT_TYPE)
      // The browser must not guess another type (e.g. HTML) from the bytes.
      .header('X-Content-Type-Options', 'nosniff')
      // Only the user's own browser may cache it, and only briefly: access
      // can be revoked and the photo can change.
      .header('Cache-Control', 'private, max-age=300');

    return new StreamableFile(result.stream);
  }

  /**
   * Changing a profile (1.5). The same check order as the reads, with
   * `users@update` as the base pair:
   * 1. guards: `userId` format (400), access token (401), CSRF (403),
   *    `users@update` (403 `permission_denied`);
   * 2. the body shape (400, `@UpdateUserBody()`);
   * 3. someone else's id needs `users@update_any` (403 `ownership_denied`);
   * 4. `email` or `status` needs `users@update_any` even on the actor's own
   *    profile (403 `permission_denied`): Self changes the email through the
   *    confirmation flow, and can't block or unblock themselves;
   * 5. only now the database: 404, 409 or 200 with the safe profile.
   *
   * Steps 1-4 never touch the target, so a caller without rights gets the
   * same 403 for an existing id and a made-up one.
   */
  @Patch(':userId')
  @RequirePermission('users', 'update')
  @ApiOperation({
    summary: "Change a user's profile",
    description:
      "Own `displayName` with `users@update`. Someone else's profile, " +
      '`email` and `status` (`active` / `blocked`) also need ' +
      '`users@update_any`, even on your own profile. Returns the safe ' +
      'profile; a request that changes nothing keeps `updatedAt`.',
  })
  @ApiBody({ type: UpdateUserDto })
  @ApiOkResponse({ type: UserProfileResponse })
  async update(
    @ActorUserId() actorUserId: string,
    @Param('userId') userId: string,
    @UpdateUserBody() body: UpdateUserDto,
  ): Promise<UserProfileResponse> {
    const operation = 'UsersController.update';

    await this.ownership.assertOwnerOrAny({
      actorUserId,
      ownerId: userId,
      permission: 'users',
      anyAction: 'update_any',
      operation,
    });

    // For someone else's id `update_any` was just checked; for your own id
    // these two fields still need it.
    const changesAdminFields =
      body.email !== undefined || body.status !== undefined;
    if (actorUserId === userId && changesAdminFields) {
      await this.ownership.assertExtraPermission({
        actorUserId,
        targetId: userId,
        permission: 'users',
        action: 'update_any',
        operation,
      });
    }

    const user = await this.usersService.updateProfile(userId, body);
    return toUserProfileResponse(user, this.publicApiBaseUrl);
  }

  /** Own id, or someone else's with `users@read_any`; before any lookup. */
  private assertCanRead(
    actorUserId: string,
    userId: string,
    operation: string,
  ): Promise<void> {
    return this.ownership.assertOwnerOrAny({
      actorUserId,
      ownerId: userId,
      permission: 'users',
      anyAction: 'read_any',
      operation,
    });
  }
}

function userNotFound(): NotFoundException {
  return new NotFoundException(apiError(ErrorCode.NOT_FOUND, 'User not found'));
}
