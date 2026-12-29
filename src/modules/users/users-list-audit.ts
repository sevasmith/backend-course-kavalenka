import { Injectable, Logger } from '@nestjs/common';

import { currentRequestId } from '@/core/logging/request-context';
import { formatAuditEvent } from '@/modules/rbac/rbac-audit.logger';
import type { UserListCursorFailureReason } from './user-list-cursor';
import { USER_LIST_PARAM_NAMES } from './user-list-params';
import type {
  UserListOrder,
  UserListSearchBy,
  UserListSort,
} from './user-list-query';
import type { UserListFailureReason } from './user-list.service';
import type { UsersListLimit } from './users-list-throttle.guard';

/**
 * Why a list request failed (theory 1.7 §1.5, "by safe category"). Fixed
 * names only, never the error message or the failed check:
 * - `invalid_params`: a 400 from the query rules;
 * - `invalid_cursor`: a 400 for the cursor; which check failed is not
 *   logged either, the same as in the answer;
 * - `cursor_key` / `hmac`: the cursor could not be signed or verified (503);
 * - `database` / `query_timeout`: the page query failed (503);
 * - `rate_limit`: a 429, with the limit that was hit.
 */
export type UsersListFailureReason =
  | 'invalid_params'
  | 'invalid_cursor'
  | 'rate_limit'
  | UserListCursorFailureReason
  | UserListFailureReason;

/**
 * One `GET /admin/users` request. Ids, fixed names and numbers only: there
 * is no field for `q`, `search`, the cursor, the `status` value, the dates,
 * an email, a name, `photoUrl`, the items or the URL, so none of them can be
 * logged by accident. For search analytics the theory allows `searchBy`, the
 * presence of `status` (its name in `params`), `sort`, `order` and `limit`;
 * `search`, `created_after` and `created_before` are logged like `status`.
 */
export interface UsersListAuditEvent {
  actorUserId: string;
  /** The HTTP status the client got. */
  result: number;
  reason?: UsersListFailureReason;
  /** On a 429: which limit was hit first. */
  limit?: UsersListLimit;
  /** The names of the parameters sent, from the allowlist only. */
  params?: string;
  /** Only on success: the normalized values, after the defaults. */
  searchBy?: UserListSearchBy;
  sort?: UserListSort;
  order?: UserListOrder;
  pageLimit?: number;
  pageSize?: number;
  hasNext?: boolean;
  /** Since the request arrived, guards included. */
  durationMs?: number;
}

/**
 * The names of the parameters a request sent, in canonical order, e.g.
 * `cursor,limit,searchBy,q`, or `undefined` when there are none.
 *
 * Only names from the allowlist: an unknown name is chosen by the client
 * and could be PII or break the log line, so it is never written. The values
 * are never read.
 */
export function usedParamNames(rawQuery: unknown): string | undefined {
  if (typeof rawQuery !== 'object' || rawQuery === null) {
    return undefined;
  }
  const names = USER_LIST_PARAM_NAMES.filter((name) =>
    Object.prototype.hasOwnProperty.call(rawQuery, name),
  );
  return names.length > 0 ? names.join(',') : undefined;
}

/**
 * The audit log of the user list (theory 1.7 §1.5):
 * `users.list actorUserId=... result=200 params=limit,searchBy,q
 * searchBy=email sort=createdAt order=desc pageLimit=20 pageSize=20
 * hasNext=true durationMs=14 requestId=...`.
 *
 * The level follows the result: 2xx `log`, 4xx `warn`, 5xx `error` (the
 * stand-in for "sent to monitoring").
 */
@Injectable()
export class UsersListAuditLogger {
  private readonly logger = new Logger('UsersListAudit');

  record(event: UsersListAuditEvent): void {
    const line = formatAuditEvent('users.list', {
      actorUserId: event.actorUserId,
      result: event.result,
      reason: event.reason,
      limit: event.limit,
      params: event.params,
      searchBy: event.searchBy,
      sort: event.sort,
      order: event.order,
      pageLimit: event.pageLimit,
      pageSize: event.pageSize,
      hasNext: event.hasNext === undefined ? undefined : String(event.hasNext),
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

  /**
   * A page query that took longer than the monitoring threshold but still
   * answered (theory 1.7 §1.5, "a plan that exceeded the monitoring
   * threshold"): an early sign that an index is not used. A `warn`, since
   * the client still got its page; a timeout is logged by `record` as 503.
   */
  slowQuery(durationMs: number, thresholdMs: number): void {
    this.logger.warn(
      formatAuditEvent('users.list.slow_query', {
        durationMs,
        thresholdMs,
        requestId: currentRequestId(),
      }),
    );
  }
}
