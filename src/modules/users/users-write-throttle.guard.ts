import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';

import { ConfigService } from '@/core/config/config.service';
import { rateLimitExceeded } from '@/core/throttler/api-throttler.guard';
import type { AuthenticatedRequest } from '@/modules/rbac/rbac.guard';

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
  private readonly logger = new Logger(UsersWriteThrottleGuard.name);
  private readonly ttl: number;
  private readonly limit: number;

  constructor(
    @Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage,
    config: ConfigService,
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
      // Only ids and the handler name: no target (not admitted to it yet),
      // no body, no IP.
      this.logger.warn(
        `Rate limit exceeded, limit=users_write, ` +
          `route=${context.getClass().name}.${context.getHandler().name}, ` +
          `actorUserId=${actorUserId}`,
      );
      throw rateLimitExceeded(timeToBlockExpire);
    }

    return true;
  }
}

/** Puts a route under the per-user change limit. */
export const UsersWriteThrottle = () => UseGuards(UsersWriteThrottleGuard);
