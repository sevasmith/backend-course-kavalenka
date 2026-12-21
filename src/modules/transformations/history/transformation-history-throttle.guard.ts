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
import { elapsedMs } from '@/modules/users/users-read-audit';
import {
  auditSubject,
  TransformationHistoryAuditLogger,
  TransformationHistoryRequest,
  usedFilterNames,
} from './transformation-history-audit';

/** The throttler name, also the prefix of its keys in the shared storage. */
export const TRANSFORMATION_HISTORY_THROTTLER = 'transformation_history';

/**
 * The limit of reading the transformation history (theory 2.3 §1.6): at
 * most 60 requests per actor a minute (`THROTTLE_TRANSFORMATION_HISTORY_*`),
 * then 429 `rate_limit_exceeded`.
 *
 * - **Per actor**: the key is the verified `actorUserId`, never a client
 *   value, so changing IPs doesn't help. There is no per-IP limit: the
 *   theory asks only for "per user".
 * - **One counter for both routes**: the key has no route and no target in
 *   it, so Self and Admin requests use up the same budget, and an admin
 *   can't get more by switching `userId`.
 *
 * A route guard, so it runs after the global chain: a 400 for the `userId`
 * format, a 401 and an RBAC 403 are decided first and never counted, and
 * `request.user` is already set. It runs before the query pipe, so a
 * request with a bad query is counted too (like 1.7).
 *
 * The counters live in the shared throttler storage (process memory): with
 * several instances each one counts on its own.
 *
 * A 429 never reaches `TransformationHistoryAuditInterceptor` (guards run
 * first), so this guard writes its audit line itself.
 */
@Injectable()
export class TransformationHistoryThrottleGuard implements CanActivate {
  private readonly ttl: number;
  private readonly limit: number;

  constructor(
    @Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage,
    config: ConfigService,
    private readonly audit: TransformationHistoryAuditLogger,
    private readonly reflector: Reflector,
  ) {
    this.ttl = Number(config.get('THROTTLE_TRANSFORMATION_HISTORY_TTL'));
    this.limit = Number(config.get('THROTTLE_TRANSFORMATION_HISTORY_LIMIT'));
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<TransformationHistoryRequest>();
    const actorUserId = request.user?.id;
    if (!actorUserId) {
      // The global chain guarantees a user here; this is a second line of
      // defence against a wiring mistake (e.g. the route made `@Public()`).
      throw new UnauthorizedException();
    }

    const { isBlocked, timeToBlockExpire } = await this.storage.increment(
      `${TRANSFORMATION_HISTORY_THROTTLER}:actor:${actorUserId}`,
      this.ttl,
      this.limit,
      // Blocked for one window after going over, as the other throttlers.
      this.ttl,
      TRANSFORMATION_HISTORY_THROTTLER,
    );

    if (isBlocked) {
      // The pipe has not run, so the limit is unknown; filter names only.
      this.audit.record({
        actorUserId,
        ...auditSubject(context, this.reflector, request),
        result: HttpStatus.TOO_MANY_REQUESTS,
        reason: 'rate_limit',
        filters: usedFilterNames(request.query),
        durationMs: elapsedMs(http.getResponse<FastifyReply>()),
      });
      throw rateLimitExceeded(timeToBlockExpire);
    }

    return true;
  }
}

/**
 * Puts the route under the history limit and takes it out of the global
 * per-IP limit (10 per 10 s by default), which would cut a user off long
 * before 60 a minute.
 */
export const TransformationHistoryThrottle = () =>
  applyDecorators(
    SkipThrottle(),
    UseGuards(TransformationHistoryThrottleGuard),
  );
