import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, ThrottlerStorage } from '@nestjs/throttler';
import type { FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { rateLimitExceeded } from '@/core/throttler/api-throttler.guard';
import { DeletionAuditLogger } from './deletion-audit';

/** The throttler name, also the prefix of its keys in the shared storage. */
export const DELETION_STATUS_THROTTLER = 'deletion_status';

/**
 * Per-IP limit for `GET /users/{userId}/deletion-status` (theory 1.6):
 * 60 requests a minute by default (`THROTTLE_DELETION_STATUS_*`), then 429
 * `rate_limit_exceeded`.
 *
 * Per IP, not per user: the Self branch has no session (the user is
 * `deleting`), only a `Deletion-Receipt`, so there is no verified actor to
 * key on. The limit is what makes guessing receipts expensive.
 *
 * A route guard, so it runs after the global chain:
 * - Self branch: the access and RBAC guards step aside for the receipt, so
 *   this is the first check that does anything, before the receipt lookup.
 * - Admin branch: after the session and `users@delete` checks, before the
 *   own-id check, `users@delete_any` and the job lookup.
 * One counter per IP for both branches and every `userId`, so switching the
 * target or the branch doesn't reset it.
 *
 * The IP is `request.ip`, the same tracker the global throttler uses. The
 * counters live in the shared throttler storage (process memory).
 */
@Injectable()
export class DeletionStatusThrottleGuard implements CanActivate {
  private readonly ttl: number;
  private readonly limit: number;

  constructor(
    @Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage,
    config: ConfigService,
    private readonly audit: DeletionAuditLogger,
  ) {
    this.ttl = Number(config.get('THROTTLE_DELETION_STATUS_TTL'));
    this.limit = Number(config.get('THROTTLE_DELETION_STATUS_LIMIT'));
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();

    const { isBlocked, timeToBlockExpire } = await this.storage.increment(
      `${DELETION_STATUS_THROTTLER}:${request.ip}`,
      this.ttl,
      this.limit,
      // Blocked for one window after going over, as the other throttlers.
      this.ttl,
      DELETION_STATUS_THROTTLER,
    );

    if (isBlocked) {
      // The event and a fixed code only: never the IP, the user id or the
      // receipt.
      this.audit.record('rate_limited', { code: 'status_limit' });
      throw rateLimitExceeded(timeToBlockExpire);
    }

    return true;
  }
}

/**
 * Puts the route under the per-IP status limit and takes it out of the
 * global per-IP limit (10 per 10 s by default), so one IP has one counter
 * with the theory's number instead of two overlapping ones.
 */
export const DeletionStatusThrottle = () =>
  applyDecorators(SkipThrottle(), UseGuards(DeletionStatusThrottleGuard));
