import {
  applyDecorators,
  BadRequestException,
  CallHandler,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  NestInterceptor,
  UseInterceptors,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { Observable, tap } from 'rxjs';

import { ErrorCode } from '@/core/http/api-error';
import type { AuthenticatedRequest } from '@/modules/rbac/rbac.guard';
import { UserListCursorUnavailableError } from './user-list-cursor';
import { parseUserListParams } from './user-list-params';
import { UserListPage, UserListUnavailableError } from './user-list.service';
import { elapsedMs } from './users-read-audit';
import {
  UsersListAuditEvent,
  UsersListAuditLogger,
  usedParamNames,
} from './users-list-audit';

type UsersListRequest = AuthenticatedRequest & { query?: unknown };

/** What the error says about the outcome. */
type Outcome = Pick<UsersListAuditEvent, 'result' | 'reason'>;

/**
 * Logs the outcome of `GET /admin/users` (theory 1.7 §1.5) and passes the
 * page or the error on unchanged.
 *
 * Nest runs interceptors after the guards and before the pipes, so this
 * sees the 400s of `UserListParamsPipe` and everything the service throws:
 * - 200, with the normalized query and the page size;
 * - 400 `invalid_params` and 400 `invalid_cursor`;
 * - 503 `cursor_key`, `hmac`, `database` and `query_timeout`.
 *
 * Refusals in the guards never get here and are logged there:
 * 401 by `AccessCheckGuard`, 403 `permission_denied` and the RBAC 503 as
 * `rbac.access.*` by `RbacGuard`, 429 as `users.list` by
 * `UsersListThrottleGuard`.
 */
@Injectable()
export class UsersListAuditInterceptor implements NestInterceptor {
  constructor(private readonly audit: UsersListAuditLogger) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<UsersListRequest>();
    const actorUserId = request.user?.id;
    if (!actorUserId) {
      return next.handle();
    }

    const reply = http.getResponse<FastifyReply>();
    const params = usedParamNames(request.query);

    return next.handle().pipe(
      tap({
        next: (page: UserListPage) => {
          // The pipe already accepted this query, so parsing it again can't
          // throw; it gives the values after the defaults, never raw input.
          const { query } = parseUserListParams(request.query);
          this.audit.record({
            actorUserId,
            result: HttpStatus.OK,
            params,
            searchBy: query.search?.by,
            sort: query.sort,
            order: query.order,
            pageLimit: query.limit,
            pageSize: page.items.length,
            hasNext: page.nextCursor !== null,
            durationMs: elapsedMs(reply),
          });
        },
        error: (error: unknown) =>
          this.audit.record({
            actorUserId,
            ...outcomeOf(error),
            params,
            durationMs: elapsedMs(reply),
          }),
      }),
    );
  }
}

function outcomeOf(error: unknown): Outcome {
  if (error instanceof BadRequestException) {
    const response = error.getResponse() as { code?: unknown };
    return {
      result: HttpStatus.BAD_REQUEST,
      reason:
        response?.code === ErrorCode.INVALID_CURSOR
          ? 'invalid_cursor'
          : 'invalid_params',
    };
  }
  if (
    error instanceof UserListUnavailableError ||
    error instanceof UserListCursorUnavailableError
  ) {
    return { result: HttpStatus.SERVICE_UNAVAILABLE, reason: error.reason };
  }
  return {
    result:
      error instanceof HttpException
        ? error.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR,
  };
}

/** Logs the outcome of the user-list route. */
export const UsersListAudit = () =>
  applyDecorators(UseInterceptors(UsersListAuditInterceptor));
