import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, ThrottlerStorage } from '@nestjs/throttler';

import { ConfigService } from '@/core/config/config.service';
import { rateLimitExceeded } from '@/core/throttler/api-throttler.guard';
import type { AuthenticatedRequest } from '@/modules/rbac/rbac.guard';

/** The throttler name, also the prefix of its keys in the shared storage. */
export const USERS_READ_THROTTLER = 'users_read';

/** Whose data the caller reads: decides which of the two limits applies. */
export type ReadScope = 'self' | 'foreign';

type UsersReadRequest = AuthenticatedRequest & {
  params?: Record<string, string | undefined>;
};

/**
 * Per-user limits for reading a profile and its photo (theory 1.4 §1.6):
 * 120 requests a minute for one's own data, 60 for someone else's.
 *
 * A route guard, not a global one, on purpose: route guards always run after
 * the global chain, so `request.user` is already set by `AccessCheckGuard`.
 * The global throttler counts per IP before authentication and can't know
 * who the caller is.
 *
 * - The key is the verified `actorUserId`, never a client value, so changing
 *   the IP or the cookie jar doesn't reset the counter.
 * - Self or foreign is decided by comparing the raw `userId` parameter with
 *   the actor, without reading the target user (no lookup before the checks).
 * - One counter per user and scope, shared by the profile and photo routes:
 *   the limit is "own profile and photo", not each of them.
 * - It counts after `users@read` passed, so refused requests are not counted.
 *
 * The counters live in the same storage as the other throttlers (process
 * memory): with several instances each one counts on its own.
 */
@Injectable()
export class UsersReadThrottleGuard implements CanActivate {
  private readonly logger = new Logger(UsersReadThrottleGuard.name);
  private readonly ttl: number;
  private readonly limits: Record<ReadScope, number>;

  constructor(
    @Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage,
    config: ConfigService,
  ) {
    this.ttl = Number(config.get('THROTTLE_USERS_READ_TTL'));
    this.limits = {
      self: Number(config.get('THROTTLE_USERS_READ_SELF_LIMIT')),
      foreign: Number(config.get('THROTTLE_USERS_READ_FOREIGN_LIMIT')),
    };
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<UsersReadRequest>();
    const actorUserId = request.user?.id;
    if (!actorUserId) {
      // The global chain guarantees a user here; this is a second line of
      // defence against a wiring mistake (e.g. the route made `@Public()`).
      throw new UnauthorizedException();
    }

    const scope: ReadScope =
      request.params?.userId === actorUserId ? 'self' : 'foreign';
    const limit = this.limits[scope];

    const { isBlocked, timeToBlockExpire } = await this.storage.increment(
      `${USERS_READ_THROTTLER}:${scope}:${actorUserId}`,
      this.ttl,
      limit,
      // Blocked for one window after going over, as the other throttlers.
      this.ttl,
      USERS_READ_THROTTLER,
    );

    if (isBlocked) {
      // The route and the scope only; the full audit record is task 11.
      this.logger.warn(
        `Rate limit exceeded, route=${context.getClass().name}.${context.getHandler().name}, ` +
          `scope=${scope}, limit=${limit}/${this.ttl}ms`,
      );
      throw rateLimitExceeded(timeToBlockExpire);
    }

    return true;
  }
}

/**
 * Puts a route under the per-user read limits and takes it out of the global
 * per-IP limit (10 per 10 s by default), which would otherwise cut a user
 * off long before 120 a minute.
 */
export const UsersReadThrottle = () =>
  applyDecorators(SkipThrottle(), UseGuards(UsersReadThrottleGuard));
