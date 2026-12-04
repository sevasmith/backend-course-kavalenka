import { Injectable, Logger } from '@nestjs/common';

import type { ErasureFailureCode } from '@/core/erasure/user-data-eraser.types';
import { currentRequestId } from '@/core/logging/request-context';
import { formatAuditEvent } from '@/modules/rbac/rbac-audit.logger';
import type {
  DeletionChallengeConsumedReason,
  DeletionChallengeMethod,
} from './deletion-challenge.types';
import type { DeletionWorkerErrorCode } from './deletion-job.types';

/**
 * What happened in a user deletion (theory 1.6 §1.5 "Audit/Logs").
 *
 * - Challenge: `challenge_created`, `challenge_resent`,
 *   `challenge_email_failed`, `challenge_incorrect_entry`,
 *   `challenge_expired`, `challenge_rejected` (missing, other method,
 *   already consumed), `challenge_consumed`.
 * - Acceptance: `self_accepted`, `admin_accepted`, `idempotent_repeat`,
 *   `key_conflict`, `admin_retry` (a `failed` job queued again).
 * - User: `user_deleting`, `user_deleted` (anonymization completed).
 * - Worker: `job_claimed`, `job_succeeded`, `job_retry`, `job_failed`,
 *   `job_result_dropped` (the lease was taken over).
 * - `consistency_violation`, `rate_limited`.
 */
export type DeletionAuditEventName =
  | 'challenge_created'
  | 'challenge_resent'
  | 'challenge_email_failed'
  | 'challenge_incorrect_entry'
  | 'challenge_expired'
  | 'challenge_rejected'
  | 'challenge_consumed'
  | 'self_accepted'
  | 'admin_accepted'
  | 'idempotent_repeat'
  | 'key_conflict'
  | 'admin_retry'
  | 'user_deleting'
  | 'user_deleted'
  | 'job_claimed'
  | 'job_succeeded'
  | 'job_retry'
  | 'job_failed'
  | 'job_result_dropped'
  | 'consistency_violation'
  | 'rate_limited';

/**
 * The safe result code: why, as a fixed machine name. Never free text.
 *
 * - consumed reasons (`confirmed`, `replaced`, `attempts_exhausted`,
 *   `job_exists`, `user_inactive`);
 * - eraser and worker codes (`storage_unavailable`, `eraser_threw`, ...);
 * - `created` (a new job), `wrong_secret`, `not_found`, `wrong_method`,
 *   `consumed`, `smtp_unavailable`, `lease_lost`;
 * - consistency: `user_without_job`, `challenge_without_job`;
 * - 429: `resend_too_soon`, `send_limit`, `status_limit`.
 */
export type DeletionAuditCode =
  | DeletionChallengeConsumedReason
  | ErasureFailureCode
  | DeletionWorkerErrorCode
  | 'created'
  | 'wrong_secret'
  | 'not_found'
  | 'wrong_method'
  | 'consumed'
  | 'smtp_unavailable'
  | 'lease_lost'
  | 'user_without_job'
  | 'challenge_without_job'
  | 'resend_too_soon'
  | 'send_limit'
  | 'status_limit';

/**
 * The only details an event can carry. No field can hold a `jobId`, an
 * `Idempotency-Key`, a `Deletion-Receipt`, a user id, an email, a name, an
 * IP, a tombstone, a secret or a free-text reason: both are closed unions
 * of fixed names, and `record` copies only these two fields.
 */
export interface DeletionAuditDetails {
  code?: DeletionAuditCode;
  /** `otp` / `magic_link`: a server setting, the same for every user. */
  method?: DeletionChallengeMethod;
}

/** `success` → `log`, `refused` / `retry` → `warn`, `failure` → `error`. */
export type DeletionAuditResult = 'success' | 'refused' | 'retry' | 'failure';

const RESULTS: Readonly<Record<DeletionAuditEventName, DeletionAuditResult>> = {
  challenge_created: 'success',
  challenge_resent: 'success',
  challenge_email_failed: 'failure',
  challenge_incorrect_entry: 'refused',
  challenge_expired: 'refused',
  challenge_rejected: 'refused',
  challenge_consumed: 'success',
  self_accepted: 'success',
  admin_accepted: 'success',
  idempotent_repeat: 'success',
  key_conflict: 'refused',
  admin_retry: 'success',
  user_deleting: 'success',
  user_deleted: 'success',
  job_claimed: 'success',
  job_succeeded: 'success',
  job_retry: 'retry',
  job_failed: 'failure',
  job_result_dropped: 'refused',
  consistency_violation: 'failure',
  rate_limited: 'refused',
};

/**
 * The audit log of user deletion:
 * `users.deletion event=job_retry result=retry code=storage_unavailable
 * at=2026-12-04T10:00:00.000Z requestId=...`.
 *
 * Only the kind of operation, a safe result code and the time (1.6 §1.5).
 * `requestId` is a random UUID of the HTTP request (1.2: every audit event
 * has one); it says nothing about the user and is absent in the worker,
 * which runs outside any request.
 */
@Injectable()
export class DeletionAuditLogger {
  private readonly logger = new Logger('DeletionAudit');

  record(
    event: DeletionAuditEventName,
    details: DeletionAuditDetails = {},
  ): void {
    const result = RESULTS[event];
    const line = formatAuditEvent('users.deletion', {
      event,
      result,
      code: details.code,
      method: details.method,
      at: new Date().toISOString(),
      requestId: currentRequestId(),
    });

    if (result === 'failure') {
      this.logger.error(line);
    } else if (result === 'success') {
      this.logger.log(line);
    } else {
      this.logger.warn(line);
    }
  }
}
