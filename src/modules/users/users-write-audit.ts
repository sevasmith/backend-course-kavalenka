import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { currentRequestId } from '@/core/logging/request-context';
import { formatAuditEvent } from '@/modules/rbac/rbac-audit.logger';
import type { RbacUnavailableCategory } from '@/modules/rbac/rbac-policy-snapshot.service';
import type { UserStatus } from './user.types';

/** The changing routes (theory 1.5 §1.5). */
export type UsersWriteOperation =
  | 'profile_update'
  | 'photo_replace'
  | 'photo_clear';

export const USERS_WRITE_OPERATION_KEY = 'users:writeOperation';

/**
 * Why a change was refused or failed. Fixed names only, never an error
 * message (it can quote the query, the email or a path).
 * - `email_conflict`: the unique index on `users.email` (409);
 * - `user_not_editable`: `pending` / `deleting` / `deleted` (409);
 * - `last_rbac_manager`: blocking would leave no active `rbac@manage` (409);
 * - `rate_limited`: the per-user change limit (429);
 * - `database`, `storage`: a dependency is down (503);
 * - an RBAC category: the policy for the `users@update_any` check (503).
 */
export type UsersWriteFailureReason =
  | 'email_conflict'
  | 'user_not_editable'
  | 'last_rbac_manager'
  | 'rate_limited'
  | 'database'
  | 'storage'
  | RbacUnavailableCategory;

/**
 * A 503 of a changing route that knows which dependency failed, so the audit
 * line can say it. The response body stays the neutral `service_unavailable`.
 */
export class UsersWriteUnavailableError extends ServiceUnavailableException {
  constructor(
    readonly reason: 'database' | 'storage',
    message: string,
  ) {
    super(apiError(ErrorCode.SERVICE_UNAVAILABLE, message));
  }
}

/**
 * One changing request. Ids, fixed names and numbers only: there is no field
 * for a value (email, name, status), `photo_key`, bytes, token, cookie or
 * body, so none of them can be logged by accident.
 */
export interface UsersWriteAuditEvent {
  operation: UsersWriteOperation;
  actorUserId: string;
  /** Only after admission (own id, or `users@update_any`). */
  targetUserId?: string;
  /** PATCH only: the names of the sent fields, never their values. */
  fields?: readonly string[];
  /** The HTTP status the client got. */
  result: number;
  reason?: UsersWriteFailureReason;
  /** Since the request arrived, guards included. */
  durationMs?: number;
}

/** What a committed change did, beyond "the request succeeded". */
export type UsersChangeEvent =
  | {
      event: 'status_changed';
      targetUserId: string;
      from: UserStatus;
      to: UserStatus;
    }
  | {
      event: 'photo_uploaded' | 'photo_replaced' | 'photo_cleared';
      targetUserId: string;
      /** The job that deletes the old object: its id, never its key. */
      cleanupJobId?: string;
    };

/**
 * The audit log of the 1.5 changing routes, two kinds of lines:
 *
 * - `users.write`: the outcome of each request, success or refusal:
 *   `users.write operation=profile_update actorUserId=... targetUserId=...
 *   fields=displayName,status result=200 durationMs=9 requestId=...`;
 * - `users.change`: what a committed change did, written after the commit
 *   (a rolled-back change is never logged as done):
 *   `users.change event=status_changed targetUserId=... from=active
 *   to=blocked requestId=...`. The `requestId` links it to the
 *   `users.write` line with the actor.
 *
 * The level follows the result, as in `UsersReadAuditLogger`: 2xx `log`,
 * 4xx `warn`, 5xx `error`.
 */
@Injectable()
export class UsersWriteAuditLogger {
  private readonly logger = new Logger('UsersWriteAudit');

  record(event: UsersWriteAuditEvent): void {
    const line = formatAuditEvent('users.write', {
      operation: event.operation,
      actorUserId: event.actorUserId,
      targetUserId: event.targetUserId,
      fields: event.fields?.length ? event.fields.join(',') : undefined,
      result: event.result,
      reason: event.reason,
      durationMs: event.durationMs,
      requestId: currentRequestId(),
    });

    if (event.result >= 500) {
      this.logger.error(line);
    } else if (event.result >= 400) {
      this.logger.warn(line);
    } else {
      this.logger.log(line);
    }
  }

  change(event: UsersChangeEvent): void {
    this.logger.log(
      formatAuditEvent('users.change', {
        ...event,
        requestId: currentRequestId(),
      }),
    );
  }
}
