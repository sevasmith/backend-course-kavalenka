import { Injectable, Logger } from '@nestjs/common';

import { currentRequestId } from '@/core/logging/request-context';
import { formatAuditEvent } from '@/modules/rbac/rbac-audit.logger';
import type {
  EmailChangeChallengeConsumedReason,
  EmailChangeChallengeMethod,
} from './email-change-challenge.types';

/**
 * What happened to a Self email change (theory 1.5 §1.5: "creation, resend,
 * incorrect entry, expiration, conflict, and successful confirmation").
 */
export type EmailChangeAuditEventName =
  | 'created'
  | 'replaced'
  | 'resent'
  | 'email_sent'
  | 'email_failed'
  | 'confirmed'
  | 'incorrect_entry'
  | 'attempts_exhausted'
  | 'expired'
  | 'conflict'
  | 'rate_limited'
  | 'rejected'
  | 'unavailable';

/**
 * One email-change event. Ids, fixed names and numbers only: there is no
 * field for the new or the old address, the OTP, the token or its HMAC, so
 * none of them can be logged by accident.
 */
export interface EmailChangeAuditEvent {
  event: EmailChangeAuditEventName;
  userId: string;
  challengeId?: string;
  method?: EmailChangeChallengeMethod;
  /** A fixed name: why it was refused or failed. */
  reason?: string;
  consumedReason?: EmailChangeChallengeConsumedReason | null;
  /** Wrong OTP entries so far. */
  attempts?: number;
  retryAfterSeconds?: number;
}

/** Events that are a normal step of the flow, logged at `log` level. */
const SUCCESS_EVENTS: ReadonlySet<EmailChangeAuditEventName> = new Set([
  'created',
  'replaced',
  'resent',
  'email_sent',
  'confirmed',
]);

/** Something the service could not do, logged at `error` level. */
const FAILURE_EVENTS: ReadonlySet<EmailChangeAuditEventName> = new Set([
  'email_failed',
  'unavailable',
]);

/**
 * The audit log of the Self email change:
 * `users.email_change event=incorrect_entry result=refused userId=...
 * challengeId=... method=otp attempts=2 requestId=...`.
 *
 * `result` and the level follow the event: a normal step is `success`
 * (`log`), a refusal of the client is `refused` (`warn`), a dependency
 * failure is `failure` (`error`).
 */
@Injectable()
export class EmailChangeAuditLogger {
  private readonly logger = new Logger('EmailChangeAudit');

  record(event: EmailChangeAuditEvent): void {
    const result = SUCCESS_EVENTS.has(event.event)
      ? 'success'
      : FAILURE_EVENTS.has(event.event)
        ? 'failure'
        : 'refused';

    const line = formatAuditEvent('users.email_change', {
      event: event.event,
      result,
      userId: event.userId,
      challengeId: event.challengeId,
      method: event.method,
      reason: event.reason,
      consumedReason: event.consumedReason ?? undefined,
      attempts: event.attempts,
      retryAfterSeconds: event.retryAfterSeconds,
      requestId: currentRequestId(),
    });

    if (result === 'failure') {
      this.logger.error(line);
    } else if (result === 'refused') {
      this.logger.warn(line);
    } else {
      this.logger.log(line);
    }
  }
}
