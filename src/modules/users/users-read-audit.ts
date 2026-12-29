import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { currentRequestId } from '@/core/logging/request-context';
import { formatAuditEvent } from '@/modules/rbac/rbac-audit.logger';
import type { RbacUnavailableCategory } from '@/modules/rbac/rbac-policy-snapshot.service';
import type { ReadScope } from './users-read-throttle.guard';

/** The kind of read (theory 1.4 §1.5 "the kind of operation"). */
export type UsersReadOperation = 'profile' | 'photo';

export const USERS_READ_OPERATION_KEY = 'users:readOperation';

/**
 * Why a read failed. Only fixed names: never the error message, which may
 * contain the query, a path or a bucket.
 * - `database`: the users DB failed (503);
 * - `storage`: storage could not answer, or failed before the first byte (503);
 * - `photo_object_missing`: the DB has a `photo_key`, storage has no object
 *   (the row and the object disagree: a data problem, not an outage; 503);
 * - `storage_stream`: storage failed while the photo was being sent; the
 *   client got a cut-off body, not an error status;
 * - an RBAC category: the policy for the `users@read_any` check is down (503).
 */
export type UsersReadFailureReason =
  | 'database'
  | 'storage'
  | 'photo_object_missing'
  | 'storage_stream'
  | RbacUnavailableCategory;

/**
 * A 503 that knows its reason, so the audit line can say which dependency
 * failed. The response body stays the neutral `service_unavailable`.
 */
export class UsersReadUnavailableError extends ServiceUnavailableException {
  constructor(
    readonly reason: Exclude<
      UsersReadFailureReason,
      RbacUnavailableCategory | 'storage_stream'
    >,
    message: string,
  ) {
    super(apiError(ErrorCode.SERVICE_UNAVAILABLE, message));
  }
}

/**
 * One read of user data. Ids, fixed names and numbers only: there is no
 * field for an email, name, `photoUrl`, `photo_key`, bytes, token, cookie,
 * role or body, so none of them can be logged by accident.
 */
export interface UsersReadAuditEvent {
  operation: UsersReadOperation;
  scope: ReadScope;
  actorUserId: string;
  /** Only after admission (own id, or `users@read_any`). */
  targetUserId?: string;
  /** The HTTP status the client got. */
  result: number;
  reason?: UsersReadFailureReason;
  /** Since the request arrived, guards included. */
  durationMs?: number;
}

/**
 * The audit log of the 1.4 read routes:
 * `users.read operation=photo scope=foreign actorUserId=... targetUserId=...
 * result=503 reason=photo_object_missing durationMs=12 requestId=...`.
 *
 * The level follows the result, so a log search by level works:
 * 2xx `log`, 4xx `warn`, 5xx `error` (the stand-in for "sent to monitoring").
 * A failure reason is always `error`, even when the status was already 200
 * (`storage_stream`): the read failed whatever the client's status says.
 */
@Injectable()
export class UsersReadAuditLogger {
  private readonly logger = new Logger('UsersReadAudit');

  record(event: UsersReadAuditEvent): void {
    const line = formatAuditEvent('users.read', {
      operation: event.operation,
      scope: event.scope,
      actorUserId: event.actorUserId,
      targetUserId: event.targetUserId,
      result: event.result,
      reason: event.reason,
      durationMs: event.durationMs,
      requestId: currentRequestId(),
    });

    if (event.result >= 500 || event.reason) {
      this.logger.error(line);
    } else if (event.result >= 400) {
      this.logger.warn(line);
    } else {
      this.logger.log(line);
    }
  }
}

/**
 * Fastify measures the time since the request arrived, so the guards count
 * too. For the photo this is the time to the first byte, not to the end of
 * the stream.
 */
export function elapsedMs(reply: FastifyReply | undefined): number | undefined {
  const elapsed = reply?.elapsedTime;
  return typeof elapsed === 'number' ? Math.round(elapsed) : undefined;
}
