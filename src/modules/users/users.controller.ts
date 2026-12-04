import {
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Logger,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
  StreamableFile,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBody,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
} from '@nestjs/swagger';
import { ModuleRef } from '@nestjs/core';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { ParamFormat } from '@/core/http/param-format.guard';
import { StrictBody } from '@/core/http/strict-json-body';
import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import type { StorageAdapter } from '@/core/storage/storage.types';
import { clearAuthCookies } from '@/modules/auth/auth-cookies';
import type { AuthCookieSameSite } from '@/core/config/config.types';
import { AccessCheckGuard } from '@/modules/auth/access-check.guard';
import { RbacOwnershipService } from '@/modules/rbac/rbac-ownership.service';
import {
  ActorUserId,
  AuditWithoutUserIds,
  ReceiptHeader,
  RequirePermission,
} from '@/modules/rbac/rbac.decorators';
import type { AuthenticatedRequest } from '@/modules/rbac/rbac.guard';
import { RbacGuard } from '@/modules/rbac/rbac.guard';
import {
  hasServablePhoto,
  toUserProfileResponse,
  UserProfileResponse,
} from './dto/user-profile.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import {
  ConfirmEmailChangeDto,
  EmailChangeAcceptedDto,
  ResendEmailChangeDto,
  StartEmailChangeDto,
} from './dto/email-change.dto';
import {
  ConfirmDeletionDto,
  DeletionAcceptedDto,
  DeletionChallengeAcceptedDto,
  DeletionStatusDto,
  ResendDeletionChallengeDto,
  toDeletionAccepted,
  toDeletionStatus,
} from './dto/deletion-challenge.dto';
import { DeletionAcceptanceService } from './deletion-acceptance.service';
import {
  DELETION_RECEIPT_HEADER,
  DeletionStatusService,
} from './deletion-status.service';
import { DeletionStatusThrottle } from './deletion-status-throttle.guard';
import { EmailChangeService } from './email-change.service';
import {
  IDEMPOTENCY_KEY_HEADER,
  IdempotencyKey,
  RequireIdempotencyKey,
} from './idempotency-key';
import { readPhotoUpload } from './photo-upload';
import { SelfDeletionService } from './self-deletion.service';
import { UpdateUserBody } from './update-user-body';
import { UserPhotoService } from './user-photo.service';
import { USER_ID_PATTERN } from './user-id';
import {
  ApiClearPhotoDocs,
  ApiConfirmEmailChangeDocs,
  ApiReplacePhotoDocs,
  ApiResendEmailChangeDocs,
  ApiStartEmailChangeDocs,
  ApiUpdateUserDocs,
  ApiUserPhotoResponses,
  ApiUserProfileErrors,
  ApiUsersRead,
} from './users-api-docs';
import { UsersReadUnavailableError } from './users-read-audit';
import { UsersReadAudit } from './users-read-audit.interceptor';
import { UsersReadThrottle } from './users-read-throttle.guard';
import { UsersWriteAudit } from './users-write-audit.interceptor';
import { UsersWriteThrottle } from './users-write-throttle.guard';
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
 * as `users.read`; the guards log their own refusals. On the deletion routes
 * `@AuditWithoutUserIds()` keeps user ids out of those logs (1.6 §1.5).
 */
@Controller('users')
@ApiUsersRead()
@ParamFormat({ userId: USER_ID_PATTERN })
export class UsersController {
  private readonly logger = new Logger(UsersController.name);
  private readonly publicApiBaseUrl: string;
  private readonly cookieSameSite: AuthCookieSameSite;

  constructor(
    private readonly usersService: UsersService,
    private readonly ownership: RbacOwnershipService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    private readonly emailChangeService: EmailChangeService,
    private readonly userPhotoService: UserPhotoService,
    private readonly selfDeletionService: SelfDeletionService,
    private readonly deletionAcceptance: DeletionAcceptanceService,
    private readonly deletionStatus: DeletionStatusService,
    private readonly rbacGuard: RbacGuard,
    private readonly moduleRef: ModuleRef,
    configService: ConfigService,
  ) {
    this.publicApiBaseUrl = configService.get('PUBLIC_API_BASE_URL');
    this.cookieSameSite = configService.get('AUTH_COOKIE_SAME_SITE');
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
   *    `users@update` (403 `permission_denied`), then the per-user change
   *    limit shared with the photo routes (429 `rate_limit_exceeded`);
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
  @UsersWriteThrottle()
  @UsersWriteAudit('profile_update')
  @ApiOperation({
    summary: "Change a user's profile",
    description:
      "Own `displayName` with `users@update`. Someone else's profile, " +
      '`email` and `status` (`active` / `blocked`) also need ' +
      '`users@update_any`, even on your own profile. Returns the safe ' +
      'profile; a request that changes nothing keeps `updatedAt`.',
  })
  @ApiUpdateUserDocs()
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

  /**
   * Uploading a photo (1.5 §1.3.4). The same rights as PATCH:
   * 1. guards: `userId` format (400), access token (401), CSRF (403),
   *    `users@update` (403 `permission_denied`), the change limit (429);
   * 2. someone else's id needs `users@update_any` (403 `ownership_denied`),
   *    before the upload is read or the target looked up;
   * 3. the body: exactly one `file` part (400), at most 5 MiB (413),
   *    `multipart/form-data` (415);
   * 4. `UserPhotoService`: image checks (400 / 415), the storage write
   *    (503), then the transaction (404, 409).
   *
   * 200 with the safe profile and its new `photoUrl`.
   */
  @Put(':userId/photo')
  @RequirePermission('users', 'update')
  @UsersWriteThrottle()
  @UsersWriteAudit('photo_replace')
  @ApiOperation({
    summary: "Upload or replace a user's photo",
    description:
      "Own photo with `users@update`; someone else's also needs " +
      '`users@update_any`. One JPEG, PNG or WebP of at most 5 MiB, ' +
      '64-4096 px; stored as a WebP of at most 1024×1024 without metadata.',
  })
  @ApiReplacePhotoDocs()
  async replacePhoto(
    @ActorUserId() actorUserId: string,
    @Param('userId') userId: string,
    @Req() request: FastifyRequest,
  ): Promise<UserProfileResponse> {
    await this.ownership.assertOwnerOrAny({
      actorUserId,
      ownerId: userId,
      permission: 'users',
      anyAction: 'update_any',
      operation: 'UsersController.replacePhoto',
    });

    const upload = await readPhotoUpload(request);
    const user = await this.userPhotoService.replace(userId, upload);
    return toUserProfileResponse(user, this.publicApiBaseUrl);
  }

  /**
   * Clearing a photo (1.5 §1.3.5). The same rights as the upload:
   * `users@update`, the change limit (429), and `users@update_any` for
   * someone else's id, before the lookup. Then `UsersService.clearPhoto`: 404, 409, or 204.
   *
   * 204 also when there was no photo, so a repeated DELETE gives the same
   * answer. No body: not the old `photoUrl`, not the key.
   */
  @Delete(':userId/photo')
  @RequirePermission('users', 'update')
  @UsersWriteThrottle()
  @UsersWriteAudit('photo_clear')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: "Remove a user's photo",
    description:
      "Own photo with `users@update`; someone else's also needs " +
      '`users@update_any`. The stored object is deleted in the background. ' +
      '204 also when there is no photo.',
  })
  @ApiClearPhotoDocs()
  async clearPhoto(
    @ActorUserId() actorUserId: string,
    @Param('userId') userId: string,
  ): Promise<void> {
    await this.ownership.assertOwnerOrAny({
      actorUserId,
      ownerId: userId,
      permission: 'users',
      anyAction: 'update_any',
      operation: 'UsersController.clearPhoto',
    });

    await this.usersService.clearPhoto(userId);
  }

  /**
   * Starting a Self email change (1.5 §1.3.2):
   * 1. guards: `userId` format (400), access token of an `active` user
   *    (401), CSRF (403), `users@update` (403 `permission_denied`);
   * 2. the body: JSON only (415); `newEmail`, normalized like at
   *    registration; an unknown or repeated field (400);
   * 3. Self only (403 `ownership_denied`), before any lookup: an admin
   *    changes someone's email directly with PATCH, so `users@update_any`
   *    does not open this route for someone else's id;
   * 4. the service: 401 if no longer `active`, 409 for the current or a
   *    taken address, 429 inside the 60-second pause or after 5 emails
   *    this hour, 503 if nothing was
   *    committed or the email failed after the commit.
   */
  @Post(':userId/email-change')
  @RequirePermission('users', 'update')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Start changing your own email',
    description:
      'Own id only, with `users@update`. Sends a code or link (the server ' +
      'picks the method) to the new address; the email changes only after ' +
      'confirm. A new request replaces the previous challenge.',
  })
  @ApiStartEmailChangeDocs()
  async startEmailChange(
    @ActorUserId() actorUserId: string,
    @Param('userId') userId: string,
    @StrictBody(StartEmailChangeDto) dto: StartEmailChangeDto,
  ): Promise<EmailChangeAcceptedDto> {
    this.assertSelf(actorUserId, userId, 'UsersController.startEmailChange');
    return this.emailChangeService.start(userId, dto.newEmail);
  }

  /**
   * Same checks as `startEmailChange`. The challenge is looked up by id and
   * owner, so another user's `challengeId` is a 400 like a missing one.
   * 400 / 409 / 429 for a used-up challenge by its reason, 429 inside the
   * pause.
   */
  @Post(':userId/email-change/resend')
  @RequirePermission('users', 'update')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Send a new email change code or link',
    description:
      'Own id only, with `users@update`. Same method and address, new ' +
      'secret: the old code or link stops working.',
  })
  @ApiResendEmailChangeDocs()
  async resendEmailChange(
    @ActorUserId() actorUserId: string,
    @Param('userId') userId: string,
    @StrictBody(ResendEmailChangeDto) dto: ResendEmailChangeDto,
  ): Promise<EmailChangeAcceptedDto> {
    this.assertSelf(actorUserId, userId, 'UsersController.resendEmailChange');
    return this.emailChangeService.resend(userId, dto.challengeId);
  }

  /**
   * Confirming a Self email change (1.5 §1.3.3). Needs both the secret from
   * the new mailbox **and** this user's valid session: the same guards and
   * Self check as `startEmailChange`, so a leaked link alone is not enough.
   * The magic link page reads the token from the URL fragment and POSTs it
   * here; opening the link (a GET) changes nothing.
   *
   * 200 with the safe profile (new email); 400 for a bad, expired or used
   * challenge or a wrong code (the fifth wrong code too); 401 if the user
   * is no longer `active`; 409 if the address was taken first or an admin
   * cancelled the change; 429 after the fifth wrong code; 503 if nothing
   * was committed.
   */
  @Post(':userId/email-change/confirm')
  @RequirePermission('users', 'update')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Confirm your new email',
    description:
      'Own id only, with `users@update`. Send `{challengeId, code}` (OTP) ' +
      'or `{token}` (magic link), never both. Changes the email and returns ' +
      'the safe profile.',
  })
  @ApiConfirmEmailChangeDocs()
  async confirmEmailChange(
    @ActorUserId() actorUserId: string,
    @Param('userId') userId: string,
    @StrictBody(ConfirmEmailChangeDto) dto: ConfirmEmailChangeDto,
  ): Promise<UserProfileResponse> {
    this.assertSelf(actorUserId, userId, 'UsersController.confirmEmailChange');
    const user = await this.emailChangeService.confirm(userId, dto);
    return toUserProfileResponse(user, this.publicApiBaseUrl);
  }

  /**
   * Starting a Self account deletion (1.6 §1.3.1):
   * 1. guards: `userId` format (400), access token of an `active` user
   *    (401), CSRF (403), `users@delete` (403 `permission_denied`);
   * 2. no body: like the other no-body routes, a sent body is ignored;
   * 3. Self only (403 `ownership_denied`), before any lookup: an admin
   *    deletes someone else with `DELETE /users/{userId}`, so
   *    `users@delete_any` does not open this route;
   * 4. the service: 401 if no longer `active`, 409 if a deletion job
   *    already exists, 429 inside the 60-second pause or after 5 emails
   *    an hour (shared with resend), 503 if nothing was
   *    committed or the email failed after the commit (then with the safe
   *    challenge fields and `retryAfterSeconds`).
   */
  @Post(':userId/deletion-challenge')
  @AuditWithoutUserIds()
  @RequirePermission('users', 'delete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Start deleting your own account',
    description:
      'Own id only, with `users@delete`. Sends a code or link (the server ' +
      'picks the method) to your current address. A new request replaces ' +
      'the previous challenge.',
  })
  @ApiAcceptedResponse({ type: DeletionChallengeAcceptedDto })
  async startDeletionChallenge(
    @ActorUserId() actorUserId: string,
    @Param('userId') userId: string,
  ): Promise<DeletionChallengeAcceptedDto> {
    this.assertSelf(
      actorUserId,
      userId,
      'UsersController.startDeletionChallenge',
    );
    return this.selfDeletionService.initiate(userId);
  }

  /**
   * Same checks as `startDeletionChallenge`, plus the body (JSON only, 415;
   * `challengeId` as a UUID, an unknown or repeated field: 400). The
   * service maps a used-up challenge by its reason: not found, `replaced`,
   * `confirmed` or `user_inactive` 400, `attempts_exhausted` 429,
   * `job_exists` 409; 429 inside the pause or after 5 emails an hour;
   * 503 like on start.
   */
  @Post(':userId/deletion-challenge/resend')
  @AuditWithoutUserIds()
  @RequirePermission('users', 'delete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Send a new account deletion code or link',
    description:
      'Own id only, with `users@delete`. Same method, new secret: the old ' +
      'code or link stops working.',
  })
  @ApiBody({ type: ResendDeletionChallengeDto })
  @ApiAcceptedResponse({ type: DeletionChallengeAcceptedDto })
  async resendDeletionChallenge(
    @ActorUserId() actorUserId: string,
    @Param('userId') userId: string,
    @StrictBody(ResendDeletionChallengeDto) dto: ResendDeletionChallengeDto,
  ): Promise<DeletionChallengeAcceptedDto> {
    this.assertSelf(
      actorUserId,
      userId,
      'UsersController.resendDeletionChallenge',
    );
    return this.selfDeletionService.resend(userId, dto.challengeId);
  }

  /**
   * Confirming a Self account deletion (1.6 §1.3.2). The order is the
   * point of this route:
   * 1. `userId` format, then `Idempotency-Key` (exactly 32 lowercase hex):
   *    400 from `ParamFormatGuard`, the first guard, so before any session
   *    check. Then the body: JSON only (415), exactly one of
   *    `{challengeId, code}` or `{token}` (400). CSRF is a global guard and
   *    runs before the body.
   * 2. The idempotent repeat, **before the session**: the key's job is this
   *    user's → 202 with its current status; another user's → 409. After
   *    acceptance the user is `deleting` and the session no longer works,
   *    so a client whose 202 was lost could never get it again otherwise.
   * 3. Only now the protected chain, run here, not by the guards:
   *    `@ReceiptHeader('Idempotency-Key')` makes the global access and RBAC
   *    guards step aside when the header is present (the handler "checks
   *    the receipt"). Without a valid header step 1 already answered 400.
   *    Access + `active` (401), `users@delete` (403
   *    `permission_denied`), Self (403 `ownership_denied`).
   * 4. The service: challenge checks (400 / 401 / 429), the acceptance
   *    (409 last `rbac@manage` holder or key race), 503 if not committed.
   * 5. 202 with `jobId`, `status`, `statusUrl`, and expired access and
   *    refresh cookies: the session ends with the account.
   */
  @Post(':userId/deletion-confirm')
  @AuditWithoutUserIds()
  @RequireIdempotencyKey()
  @ReceiptHeader(IDEMPOTENCY_KEY_HEADER)
  @RequirePermission('users', 'delete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Confirm deleting your own account',
    description:
      'Own id only, with `users@delete`. Send `{challengeId, code}` (OTP) ' +
      'or `{token}` (magic link), never both, and a new random ' +
      '`Idempotency-Key`: it becomes the `jobId`. Retrying with the same ' +
      'key returns the same job, even after the session has ended.',
  })
  @ApiHeader({
    name: IDEMPOTENCY_KEY_HEADER,
    required: true,
    description: '32 lowercase hex characters from 16 random bytes.',
    schema: { type: 'string', pattern: '^[0-9a-f]{32}$' },
  })
  @ApiBody({ type: ConfirmDeletionDto })
  @ApiAcceptedResponse({ type: DeletionAcceptedDto })
  async confirmDeletion(
    @Param('userId') userId: string,
    @IdempotencyKey() jobId: string,
    @StrictBody(ConfirmDeletionDto) dto: ConfirmDeletionDto,
    @Req() request: FastifyRequest & AuthenticatedRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DeletionAcceptedDto> {
    const operation = 'UsersController.confirmDeletion';

    const repeat = await this.selfDeletionService.findRepeat(userId, jobId);
    if (repeat) {
      // The same answer as the first time, cookies included: the session
      // of a `deleting` user is dead anyway.
      clearAuthCookies(reply, this.cookieSameSite);
      return toDeletionAccepted(userId, repeat);
    }

    const actorUserId = await this.runProtectedChain(
      request,
      'users',
      'delete',
      operation,
    );
    this.assertSelf(actorUserId, userId, operation);

    const job = await this.selfDeletionService.confirm(userId, jobId, dto);
    clearAuthCookies(reply, this.cookieSameSite);
    return toDeletionAccepted(userId, job);
  }

  /**
   * An admin deleting another user (1.6 §1.3.3). No email challenge: the
   * admin's session stays valid, so the usual global guards run.
   * 1. guards: `userId` and `Idempotency-Key` format (400), access token
   *    of an `active` user (401), CSRF (403), `users@delete` (403
   *    `permission_denied`);
   * 2. own id → 403 `self_confirmation_required`: you delete yourself only
   *    through the challenge and `deletion-confirm`;
   * 3. `users@delete_any` (403 `ownership_denied`), before any lookup;
   * 4. the service: the key on another target → 409; missing target → 404;
   *    an existing job → 202 with it (`failed` is queued again); the last
   *    active `rbac@manage` holder → 409; `deleting` / `deleted` without a
   *    job or nothing committed → 503.
   */
  @Delete(':userId')
  @AuditWithoutUserIds()
  @RequireIdempotencyKey()
  @RequirePermission('users', 'delete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Delete another user',
    description:
      "Someone else's id, with `users@delete` and `users@delete_any`. " +
      'Blocks access at once and starts a background job. Send a new ' +
      'random `Idempotency-Key`: it becomes the `jobId`. Retrying with the ' +
      'same key returns the same job; a `failed` job is queued again. ' +
      'Your own account is deleted only by email confirmation.',
  })
  @ApiHeader({
    name: IDEMPOTENCY_KEY_HEADER,
    required: true,
    description: '32 lowercase hex characters from 16 random bytes.',
    schema: { type: 'string', pattern: '^[0-9a-f]{32}$' },
  })
  @ApiAcceptedResponse({ type: DeletionAcceptedDto })
  async deleteUser(
    @ActorUserId() actorUserId: string,
    @Param('userId') userId: string,
    @IdempotencyKey() jobId: string,
  ): Promise<DeletionAcceptedDto> {
    const operation = 'UsersController.deleteUser';
    if (actorUserId === userId) {
      this.logger.warn(
        `Admin deletion refused, operation=${operation}, category=self_confirmation_required`,
      );
      throw new ForbiddenException(
        apiError(
          ErrorCode.SELF_CONFIRMATION_REQUIRED,
          'Confirm the deletion of your own account by email',
        ),
      );
    }
    await this.ownership.assertOwnerOrAny({
      actorUserId,
      ownerId: userId,
      permission: 'users',
      anyAction: 'delete_any',
      operation,
    });

    const job = await this.deletionAcceptance.acceptByAdmin(userId, jobId);
    return toDeletionAccepted(userId, job);
  }

  /**
   * The state of a deletion job (1.6 §1.3.4). Two branches, chosen only by
   * whether the `Deletion-Receipt` header is there (the same rule the
   * guards use, `resolveRequestAccess`):
   *
   * - **Self** (header sent): the user is `deleting`, so their session no
   *   longer works. `@ReceiptHeader()` makes the access and RBAC guards step
   *   aside, the cookie is not read, and the receipt (the `jobId`) must be
   *   a job of this `userId`. Unknown, malformed or another user's → 404.
   * - **Admin** (no header): the guards ran as usual (401, `users@delete`
   *   403). Own id → 403 (use the receipt); `users@delete_any` before any
   *   lookup (403 `ownership_denied`); missing user or job → 404.
   *
   * 200 with `jobId`, `status`, `createdAt`, `updatedAt`, `finishedAt`.
   * Only reads: it never starts or retries a job.
   *
   * `@DeletionStatusThrottle()`: 60 requests per IP a minute for both
   * branches, checked before the receipt or job lookup, then 429.
   */
  @Get(':userId/deletion-status')
  @AuditWithoutUserIds()
  @ReceiptHeader(DELETION_RECEIPT_HEADER)
  @DeletionStatusThrottle()
  @RequirePermission('users', 'delete')
  @ApiOperation({
    summary: 'Check the state of an account deletion',
    description:
      'Your own account: send the `jobId` from the 202 in the ' +
      "`Deletion-Receipt` header; no session is needed. Someone else's: " +
      'no header, a session with `users@delete` and `users@delete_any`.',
  })
  @ApiHeader({
    name: DELETION_RECEIPT_HEADER,
    required: false,
    description:
      'Self only: the `jobId`, 32 lowercase hex characters. When sent, the ' +
      'auth cookie is ignored.',
    schema: { type: 'string', pattern: '^[0-9a-f]{32}$' },
  })
  @ApiOkResponse({ type: DeletionStatusDto })
  async findDeletionStatus(
    @Param('userId') userId: string,
    @Req() request: FastifyRequest & AuthenticatedRequest,
  ): Promise<DeletionStatusDto> {
    const operation = 'UsersController.findDeletionStatus';
    const receipt = request.headers[DELETION_RECEIPT_HEADER.toLowerCase()];
    if (receipt !== undefined) {
      const job = await this.deletionStatus.findBySelfReceipt(userId, receipt);
      return toDeletionStatus(job);
    }

    // No header: the guards authenticated the actor.
    const actorUserId = request.user?.id;
    if (!actorUserId) {
      throw new UnauthorizedException();
    }
    if (actorUserId === userId) {
      this.logger.warn(
        `Deletion status refused, operation=${operation}, category=permission_denied`,
      );
      throw new ForbiddenException(
        apiError(
          ErrorCode.PERMISSION_DENIED,
          'Use the Deletion-Receipt header for your own account',
        ),
      );
    }
    await this.ownership.assertOwnerOrAny({
      actorUserId,
      ownerId: userId,
      permission: 'users',
      anyAction: 'delete_any',
      operation,
    });

    return toDeletionStatus(await this.deletionStatus.findForAdmin(userId));
  }

  /**
   * The checks the global `AccessCheckGuard` and `RbacGuard` make, for a
   * route where they stepped aside because of a receipt header: the same
   * code, so the same 401 / 403 / 503 and the same logs.
   *
   * `AccessCheckGuard` lives in `AuthModule`, which imports this module, so
   * it can't be injected here without a module cycle; `ModuleRef` finds the
   * one instance the app already has.
   */
  private async runProtectedChain(
    request: FastifyRequest & AuthenticatedRequest,
    permission: string,
    action: string,
    operation: string,
  ): Promise<string> {
    const accessCheck = this.moduleRef.get(AccessCheckGuard, {
      strict: false,
    });
    const actorUserId = await accessCheck.authenticate(request);
    await this.rbacGuard.assertPermission(
      request,
      { permission, action },
      operation,
    );
    return actorUserId;
  }

  /**
   * Self-only routes: someone else's id is a 403 whatever the actor's
   * rights, before any lookup, so it can't tell whether the id exists.
   *
   * `ownership_denied`, like the 1.3 helper for someone else's data (the
   * plan notes leave the exact code for the mentor to confirm). Not through
   * `RbacOwnershipService`: no `*_any` right can open these routes, so there
   * is no RBAC decision to make or log.
   */
  private assertSelf(
    actorUserId: string,
    userId: string,
    operation: string,
  ): void {
    if (actorUserId === userId) {
      return;
    }
    // No actor id: the deletion routes use this check too, and their logs
    // must not carry user ids (1.6 §1.5). The request id links the line to
    // the request.
    this.logger.warn(
      `Self-only route refused, operation=${operation}, category=ownership_denied`,
    );
    throw new ForbiddenException(
      apiError(
        ErrorCode.OWNERSHIP_DENIED,
        'Not allowed to access this resource',
      ),
    );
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
