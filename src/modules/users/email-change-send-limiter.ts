import { Inject, Injectable } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';

import { ConfigService } from '@/core/config/config.service';
import { rateLimitExceeded } from '@/core/throttler/api-throttler.guard';
import { EmailChangeAuditLogger } from './email-change-audit';

/** The throttler name, also the prefix of its keys in the shared storage. */
export const EMAIL_CHANGE_THROTTLER = 'email_change';

/**
 * At most 5 email-change emails per user an hour (theory 1.5 §1.4,
 * `THROTTLE_EMAIL_CHANGE_*`), on top of the 60-second pause between them.
 * Start and resend share the counter.
 *
 * Not a route guard: the limit is on **emails**, so `EmailChangeService`
 * calls this only after every other check passed (session, 409 for a taken
 * address, a consumed challenge, the 60-second pause). A request that is
 * refused for another reason sends nothing and costs nothing.
 *
 * Called before any write in the transaction, so a 429 rolls back nothing.
 * A slot is spent even if the commit or SMTP then fails: the safe side for
 * a limit that protects other people's mailboxes. The storage has its own
 * connections, so the count is not part of the transaction.
 */
@Injectable()
export class EmailChangeSendLimiter {
  private readonly ttl: number;
  private readonly limit: number;

  constructor(
    @Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage,
    config: ConfigService,
    private readonly audit: EmailChangeAuditLogger,
  ) {
    this.ttl = Number(config.get('THROTTLE_EMAIL_CHANGE_TTL'));
    this.limit = Number(config.get('THROTTLE_EMAIL_CHANGE_LIMIT'));
  }

  /** Takes one email from the user's budget, or throws 429. */
  async consume(userId: string): Promise<void> {
    const { isBlocked, timeToBlockExpire } = await this.storage.increment(
      `${EMAIL_CHANGE_THROTTLER}:${userId}`,
      this.ttl,
      this.limit,
      this.ttl,
      EMAIL_CHANGE_THROTTLER,
    );

    if (isBlocked) {
      this.audit.record({
        event: 'rate_limited',
        userId,
        reason: 'hourly_limit',
        retryAfterSeconds: Math.max(1, Math.ceil(timeToBlockExpire)),
      });
      throw rateLimitExceeded(timeToBlockExpire);
    }
  }
}
