import { createHmac } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';

/**
 * Turns "who is limited" (an IP, a user id, an email) into the key of a
 * stored counter, so the table never contains the value itself.
 *
 * A keyed HMAC, like `AuditIdService.forEmail`: without the key nobody can
 * hash a list of known emails, or all IPv4 addresses, and look for a match.
 * It uses the same `AUDIT_LOG_HMAC_KEY`; the fixed first element makes these
 * hashes a separate set, so a counter can't be matched with an id in the
 * logs. All instances need the same key, or each one counts on its own.
 */
@Injectable()
export class RateLimitKeyHasher {
  constructor(private readonly config: ConfigService) {}

  /** `limit` is the name of the limit: each one has its own counters. */
  hash(limit: string, subject: string): string {
    return (
      createHmac('sha256', this.config.get('AUDIT_LOG_HMAC_KEY'))
        // JSON keeps the borders: ("a", "b:c") differs from ("a:b", "c").
        .update(JSON.stringify(['rate-limit-counter', limit, subject]))
        .digest('hex')
    );
  }
}
