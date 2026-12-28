import {
  ExecutionContext,
  Injectable,
  Logger,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { currentRequestId } from '@/core/logging/request-context';
import {
  formatAuditEvent,
  safeEntityId,
} from '@/modules/rbac/rbac-audit.logger';
import type { AuthenticatedRequest } from '@/modules/rbac/rbac.guard';
import type { TransformationHistoryCursorFailureReason } from './transformation-history-cursor';
import { HISTORY_PARAM_NAMES } from './transformation-history-params';
import type { TransformationHistoryFailureReason } from './transformation-history.service';

/** Which route served the request: own history or another user's. */
export type TransformationHistoryScope = 'self' | 'admin';

export const TRANSFORMATION_HISTORY_SCOPE_KEY = 'transformationHistory:scope';

/**
 * Marks a history route with its scope, so the audit interceptor and the
 * throttle guard can say Self or Admin without guessing from the URL.
 */
export const TransformationHistoryScopeOf = (
  scope: TransformationHistoryScope,
) => SetMetadata(TRANSFORMATION_HISTORY_SCOPE_KEY, scope);

/**
 * Why a history request failed (theory 2.3 §1.5), by safe category. Fixed
 * names only, never the error message or the failed check:
 * - `invalid_params`: a 400 from the query rules or for the `userId`
 *   format;
 * - `invalid_cursor`: a 400 for the cursor; which check failed is not
 *   logged either, the same as in the answer;
 * - `not_found`: the admin target does not exist (404);
 * - `rate_limit`: a 429;
 * - `cursor_key` / `hmac`: the cursor could not be signed or verified (503);
 * - `database` / `query_timeout`: the page query failed (503);
 * - `target_lookup`: the admin target could not be looked up (503).
 */
export type TransformationHistoryAuditReason =
  | 'invalid_params'
  | 'invalid_cursor'
  | 'not_found'
  | 'rate_limit'
  | 'target_lookup'
  | TransformationHistoryCursorFailureReason
  | TransformationHistoryFailureReason;

/**
 * One history request. Ids, fixed names and numbers only: there is no field
 * for the cursor, a filter value, an item, a file name, an email or the
 * URL, so none of them can be logged by accident.
 */
export interface TransformationHistoryAuditEvent {
  actorUserId: string;
  scope?: TransformationHistoryScope;
  /** Admin only, and only once `history_any` let the request through. */
  targetUserId?: string;
  /** The HTTP status the client got. */
  result: number;
  reason?: TransformationHistoryAuditReason;
  /** The names of the filters sent, from the allowlist only. */
  filters?: string;
  /** The page size after the default; only when the query was valid. */
  limit?: number;
  /** Only on success: how many items the page has. */
  itemCount?: number;
  /** Since the request arrived, guards included. */
  durationMs?: number;
}

/**
 * The filters of the history query: every parameter except `cursor` and
 * `limit`, which are the position and the page size, not filters.
 */
const HISTORY_FILTER_NAMES = HISTORY_PARAM_NAMES.filter(
  (name) => name !== 'cursor' && name !== 'limit',
);

/**
 * The names of the filters a request sent, in canonical order, e.g.
 * `type,status,createdAtFrom`, or `undefined` when there are none.
 *
 * Only names from the allowlist: an unknown name is chosen by the client
 * and could be PII or break the log line, so it is never written. The values
 * are never read.
 */
export function usedFilterNames(rawQuery: unknown): string | undefined {
  if (typeof rawQuery !== 'object' || rawQuery === null) {
    return undefined;
  }
  const names = HISTORY_FILTER_NAMES.filter((name) =>
    Object.prototype.hasOwnProperty.call(rawQuery, name),
  );
  return names.length > 0 ? names.join(',') : undefined;
}

/** What a history request carries that the audit reads. */
export type TransformationHistoryRequest = AuthenticatedRequest & {
  query?: unknown;
  params?: Record<string, unknown>;
};

/**
 * Who the request is about: the route's scope and, on the Admin route, the
 * target. Called only after `RbacGuard` let the request through, so the
 * target is logged only for an allowed admin request (theory 2.3 §1.5).
 * `safeEntityId` keeps anything but a UUID out of the line.
 */
export function auditSubject(
  context: ExecutionContext,
  reflector: Reflector,
  request: TransformationHistoryRequest,
): Pick<TransformationHistoryAuditEvent, 'scope' | 'targetUserId'> {
  const scope = reflector.get<TransformationHistoryScope | undefined>(
    TRANSFORMATION_HISTORY_SCOPE_KEY,
    context.getHandler(),
  );
  return {
    scope,
    targetUserId:
      scope === 'admin' ? safeEntityId(request.params?.userId) : undefined,
  };
}

/**
 * The audit log of the transformation history (theory 2.3 §1.5):
 * `transformations.history actorUserId=... scope=admin targetUserId=...
 * result=200 filters=type,status limit=20 itemCount=7 durationMs=14
 * requestId=...`.
 *
 * The level follows the result: 2xx `log`, 4xx `warn`, 5xx `error` (the
 * stand-in for "sent to monitoring").
 */
@Injectable()
export class TransformationHistoryAuditLogger {
  private readonly logger = new Logger('TransformationHistoryAudit');

  record(event: TransformationHistoryAuditEvent): void {
    const line = formatAuditEvent('transformations.history', {
      actorUserId: event.actorUserId,
      scope: event.scope,
      targetUserId: event.targetUserId,
      result: event.result,
      reason: event.reason,
      filters: event.filters,
      limit: event.limit,
      itemCount: event.itemCount,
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
}
