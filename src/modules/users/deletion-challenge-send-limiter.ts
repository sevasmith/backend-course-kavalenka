import { Inject, Injectable } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';

import { ConfigService } from '@/core/config/config.service';
import { rateLimitExceeded } from '@/core/throttler/api-throttler.guard';
import { DeletionAuditLogger } from './deletion-audit';

/** The throttler name, also the prefix of its keys in the shared storage. */
export const DELETION_CHALLENGE_THROTTLER = 'deletion_challenge';

/**
 * At most 5 deletion-challenge emails per user an hour (theory 1.6,
 * `THROTTLE_DELETION_CHALLENGE_*`), on top of the 60-second pause between
 * them. Start and resend share the counter. The same shape as
 * `EmailChangeSendLimiter`.
 *
 * Not a route guard: the limit is on **emails**, so `SelfDeletionService`
 * calls this only after every other check passed (a job already exists,
 * the user is no longer `active`, a missing or consumed challenge, the
 * 60-second pause). A request refused for another reason sends nothing and
 * costs nothing.
 *
 * Called before any write in the transaction, so a 429 rolls back nothing.
 * A slot is spent even if the commit or SMTP then fails: the safe side for
 * a limit that protects the user's mailbox. The storage has its own
 * connections, so the count is not part of the transaction.
 */
@Injectable()
export class DeletionChallengeSendLimiter {
  private readonly ttl: number;
  private readonly limit: number;

  constructor(
    @Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage,
    config: ConfigService,
    private readonly audit: DeletionAuditLogger,
  ) {
    this.ttl = Number(config.get('THROTTLE_DELETION_CHALLENGE_TTL'));
    this.limit = Number(config.get('THROTTLE_DELETION_CHALLENGE_LIMIT'));
  }

  /** Takes one email from the user's budget, or throws 429. */
  async consume(userId: string): Promise<void> {
    const { isBlocked, timeToBlockExpire } = await this.storage.increment(
      `${DELETION_CHALLENGE_THROTTLER}:${userId}`,
      this.ttl,
      this.limit,
      this.ttl,
      DELETION_CHALLENGE_THROTTLER,
    );

    if (isBlocked) {
      this.audit.record('rate_limited', { code: 'send_limit' });
      throw rateLimitExceeded(timeToBlockExpire);
    }
  }
}
