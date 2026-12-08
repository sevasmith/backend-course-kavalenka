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
import { SkipThrottle, ThrottlerStorage } from '@nestjs/throttler';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { rateLimitExceeded } from '@/core/throttler/api-throttler.guard';
import type { AuthenticatedRequest } from '@/modules/rbac/rbac.guard';
import { UsersListAuditLogger, usedParamNames } from './users-list-audit';
import { elapsedMs } from './users-read-audit';

/** The throttler name, also the prefix of its keys in the shared storage. */
export const USERS_LIST_THROTTLER = 'users_list';

type UsersListRequest = AuthenticatedRequest &
  Pick<FastifyRequest, 'ip' | 'query'>;

/** Which of the two limits a counter belongs to. */
export type UsersListLimit = 'actor' | 'ip';

/**
 * The limits of `GET /admin/users` (theory 1.7 §1.6): at most 60 requests
 * per actor and 120 per IP a minute; the first limit exceeded is a 429
 * `rate_limit_exceeded`.
 *
 * Two counters, because they stop different things:
 * - per actor: one admin (or a stolen session) paging through everyone,
 *   whatever IPs it uses. The key is the verified `actorUserId`, never a
 *   client value.
 * - per IP: several accounts from one machine, each under its own limit.
 *   The IP is `request.ip`, the same tracker the global throttler uses.
 *
 * The actor counter is checked first and the IP one only if it passed, so
 * an admin already over their own limit doesn't also use up the IP budget
 * of the others behind the same address (an office NAT).
 *
 * A route guard, so it runs after the global chain: a 401 or a 403 is
 * decided first and never counted, and `request.user` is already set.
 *
 * The counters live in the shared throttler storage (process memory): with
 * several instances each one counts on its own.
 */
@Injectable()
export class UsersListThrottleGuard implements CanActivate {
  private readonly ttl: number;
  private readonly limits: Record<UsersListLimit, number>;

  constructor(
    @Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage,
    config: ConfigService,
    private readonly audit: UsersListAuditLogger,
  ) {
    this.ttl = Number(config.get('THROTTLE_USERS_LIST_TTL'));
    this.limits = {
      actor: Number(config.get('THROTTLE_USERS_LIST_ACTOR_LIMIT')),
      ip: Number(config.get('THROTTLE_USERS_LIST_IP_LIMIT')),
    };
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<UsersListRequest>();
    const actorUserId = request.user?.id;
    if (!actorUserId) {
      // The global chain guarantees a user here; this is a second line of
      // defence against a wiring mistake (e.g. the route made `@Public()`).
      throw new UnauthorizedException();
    }

    const audit429 = (limit: UsersListLimit) =>
      this.audit.record({
        actorUserId,
        result: HttpStatus.TOO_MANY_REQUESTS,
        reason: 'rate_limit',
        limit,
        params: usedParamNames(request.query),
        durationMs: elapsedMs(
          context.switchToHttp().getResponse<FastifyReply>(),
        ),
      });

    await this.count('actor', actorUserId, audit429);
    await this.count('ip', request.ip, audit429);
    return true;
  }

  /**
   * Adds one request to the counter; when it is over, logs the 429 (the
   * IP itself is not logged, only which limit was hit) and throws it.
   */
  private async count(
    limit: UsersListLimit,
    key: string,
    onBlocked: (limit: UsersListLimit) => void,
  ): Promise<void> {
    const { isBlocked, timeToBlockExpire } = await this.storage.increment(
      `${USERS_LIST_THROTTLER}:${limit}:${key}`,
      this.ttl,
      this.limits[limit],
      // Blocked for one window after going over, as the other throttlers.
      this.ttl,
      USERS_LIST_THROTTLER,
    );

    if (isBlocked) {
      onBlocked(limit);
      throw rateLimitExceeded(timeToBlockExpire);
    }
  }
}

/**
 * Puts the route under the list limits and takes it out of the global
 * per-IP limit (10 per 10 s by default), which would cut an admin off long
 * before 60 a minute.
 */
export const UsersListThrottle = () =>
  applyDecorators(SkipThrottle(), UseGuards(UsersListThrottleGuard));
