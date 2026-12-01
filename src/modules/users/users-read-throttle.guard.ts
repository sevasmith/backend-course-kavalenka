import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Inject,
  Injectable,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SkipThrottle, ThrottlerStorage } from '@nestjs/throttler';
import type { FastifyReply } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { rateLimitExceeded } from '@/core/throttler/api-throttler.guard';
import type { AuthenticatedRequest } from '@/modules/rbac/rbac.guard';
import {
  elapsedMs,
  USERS_READ_OPERATION_KEY,
  UsersReadAuditLogger,
  UsersReadOperation,
} from './users-read-audit';

/** The throttler name, also the prefix of its keys in the shared storage. */
export const USERS_READ_THROTTLER = 'users_read';

/** Whose data the caller reads: decides which of the two limits applies. */
export type ReadScope = 'self' | 'foreign';

/**
 * Self or foreign from the raw `userId` parameter, without reading the target
 * user (no lookup before the checks). Shared with the audit interceptor, so
 * the limit and the log always agree.
 */
export function readScope(
  actorUserId: string,
  userId: string | undefined,
): ReadScope {
  return userId === actorUserId ? 'self' : 'foreign';
}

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
  private readonly ttl: number;
  private readonly limits: Record<ReadScope, number>;

  constructor(
    @Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage,
    config: ConfigService,
    private readonly reflector: Reflector,
    private readonly audit: UsersReadAuditLogger,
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

    const scope = readScope(actorUserId, request.params?.userId);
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
      // No `targetUserId`: the actor was not admitted to the target yet
      // (the ownership check comes after this guard).
      const operation = this.reflector.get<UsersReadOperation | undefined>(
        USERS_READ_OPERATION_KEY,
        context.getHandler(),
      );
      if (operation) {
        this.audit.record({
          operation,
          scope,
          actorUserId,
          result: HttpStatus.TOO_MANY_REQUESTS,
          durationMs: elapsedMs(
            context.switchToHttp().getResponse<FastifyReply>(),
          ),
        });
      }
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
