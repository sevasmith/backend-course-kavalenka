import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Inject,
  Injectable,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { FastifyReply } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { rateLimitExceeded } from '@/core/throttler/api-throttler.guard';
import type { AuthenticatedRequest } from '@/modules/rbac/rbac.guard';
import { elapsedMs } from './users-read-audit';
import {
  USERS_WRITE_OPERATION_KEY,
  UsersWriteAuditLogger,
  UsersWriteOperation,
} from './users-write-audit';

/** The throttler name, also the prefix of its keys in the shared storage. */
export const USERS_WRITE_THROTTLER = 'users_write';

/**
 * Per-user limit for changing a profile (theory 1.5 §1.4): PATCH, photo
 * upload and photo removal share one counter, 30 requests an hour by default
 * (`THROTTLE_USERS_WRITE_*`).
 *
 * Built like `UsersReadThrottleGuard`:
 * - a route guard, so it runs after the global chain and `request.user` is
 *   the verified actor; the key is the actor's id, never the IP or a client
 *   value, and never the target (an admin editing ten users uses one budget);
 * - it counts after `users@update` passed, so refused requests don't count;
 * - the counters live in the shared throttler storage (process memory).
 *
 * Unlike the read guard it keeps the global per-IP limit: 10 per 10 s never
 * cuts a user off before 30 an hour, and it still slows a flood.
 */
@Injectable()
export class UsersWriteThrottleGuard implements CanActivate {
  private readonly ttl: number;
  private readonly limit: number;

  constructor(
    @Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage,
    config: ConfigService,
    private readonly reflector: Reflector,
    private readonly audit: UsersWriteAuditLogger,
  ) {
    this.ttl = Number(config.get('THROTTLE_USERS_WRITE_TTL'));
    this.limit = Number(config.get('THROTTLE_USERS_WRITE_LIMIT'));
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const actorUserId = request.user?.id;
    if (!actorUserId) {
      // The global chain guarantees a user here; a second line of defence
      // against a wiring mistake (e.g. the route made `@Public()`).
      throw new UnauthorizedException();
    }

    const { isBlocked, timeToBlockExpire } = await this.storage.increment(
      `${USERS_WRITE_THROTTLER}:${actorUserId}`,
      this.ttl,
      this.limit,
      // Blocked for one window after going over, as the other throttlers.
      this.ttl,
      USERS_WRITE_THROTTLER,
    );

    if (isBlocked) {
      // No `targetUserId`: the actor was not admitted to the target yet
      // (the ownership check comes after this guard). No body, no IP.
      const operation = this.reflector.get<UsersWriteOperation | undefined>(
        USERS_WRITE_OPERATION_KEY,
        context.getHandler(),
      );
      if (operation) {
        this.audit.record({
          operation,
          actorUserId,
          result: HttpStatus.TOO_MANY_REQUESTS,
          reason: 'rate_limited',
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

/** Puts a route under the per-user change limit. */
export const UsersWriteThrottle = () => UseGuards(UsersWriteThrottleGuard);
