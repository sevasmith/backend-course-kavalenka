import {
  applyDecorators,
  BadRequestException,
  CallHandler,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  NestInterceptor,
  NotFoundException,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply } from 'fastify';
import { Observable, tap } from 'rxjs';

import { ErrorCode } from '@/core/http/api-error';
import {
  elapsedMs,
  UsersReadUnavailableError,
} from '@/modules/users/users-read-audit';
import { TransformerRegistry } from '../transformer.registry';
import {
  auditSubject,
  TransformationHistoryAuditEvent,
  TransformationHistoryAuditLogger,
  TransformationHistoryRequest,
  TransformationHistoryScope,
  TransformationHistoryScopeOf,
  usedFilterNames,
} from './transformation-history-audit';
import { TransformationHistoryCursorUnavailableError } from './transformation-history-cursor';
import type { TransformationHistoryPage } from './transformation-history-item';
import { parseTransformationHistoryParams } from './transformation-history-params';
import { TransformationHistoryUnavailableError } from './transformation-history.service';

/** What the error says about the outcome. */
type Outcome = Pick<TransformationHistoryAuditEvent, 'result' | 'reason'>;

/**
 * Logs the outcome of both history routes (theory 2.3 §1.5), one line per
 * request, and passes the page or the error on unchanged.
 *
 * Nest runs interceptors after the guards and before the pipes, so this
 * sees the 400s of `TransformationHistoryParamsPipe`, the admin 404 and
 * everything the service throws:
 * - 200, with the page size and the number of items;
 * - 400 `invalid_params` and 400 `invalid_cursor`;
 * - 404 `not_found` (Admin only);
 * - 503 `cursor_key`, `hmac`, `database`, `query_timeout` and
 *   `target_lookup`.
 *
 * Refusals in the guards never get here and are logged there: the 400 for
 * the `userId` format by `ParamFormatGuard`, 401 by `AccessCheckGuard`,
 * 403 `permission_denied` and the RBAC 503 as `rbac.access.*` by
 * `RbacGuard`, 429 as `transformations.history` by
 * `TransformationHistoryThrottleGuard`.
 */
@Injectable()
export class TransformationHistoryAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly audit: TransformationHistoryAuditLogger,
    private readonly reflector: Reflector,
    private readonly registry: TransformerRegistry,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<TransformationHistoryRequest>();
    const actorUserId = request.user?.id;
    if (!actorUserId) {
      return next.handle();
    }

    const reply = http.getResponse<FastifyReply>();
    const base = {
      actorUserId,
      ...auditSubject(context, this.reflector, request),
      filters: usedFilterNames(request.query),
    };

    return next.handle().pipe(
      tap({
        next: (page: TransformationHistoryPage) =>
          this.audit.record({
            ...base,
            result: HttpStatus.OK,
            limit: this.normalizedLimit(request.query),
            itemCount: page.items.length,
            durationMs: elapsedMs(reply),
          }),
        error: (error: unknown) =>
          this.audit.record({
            ...base,
            ...outcomeOf(error),
            limit: this.normalizedLimit(request.query),
            durationMs: elapsedMs(reply),
          }),
      }),
    );
  }

  /**
   * The page size after the default (`limit=20` when none was sent), or
   * `undefined` when the query itself was refused. Parsed again because
   * the pipe runs after this interceptor and keeps its result to itself;
   * only the number is kept, never a value from the query.
   */
  private normalizedLimit(rawQuery: unknown): number | undefined {
    try {
      return parseTransformationHistoryParams(rawQuery, this.registry.list())
        .query.limit;
    } catch {
      return undefined;
    }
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
  if (error instanceof NotFoundException) {
    return { result: HttpStatus.NOT_FOUND, reason: 'not_found' };
  }
  if (
    error instanceof TransformationHistoryUnavailableError ||
    error instanceof TransformationHistoryCursorUnavailableError
  ) {
    return { result: HttpStatus.SERVICE_UNAVAILABLE, reason: error.reason };
  }
  if (error instanceof UsersReadUnavailableError) {
    return { result: HttpStatus.SERVICE_UNAVAILABLE, reason: 'target_lookup' };
  }
  return {
    result:
      error instanceof HttpException
        ? error.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR,
  };
}

/**
 * Marks a history route with its scope and logs its outcome. The scope is
 * also read by `TransformationHistoryThrottleGuard` for its 429 line.
 */
export const TransformationHistoryAudit = (scope: TransformationHistoryScope) =>
  applyDecorators(
    TransformationHistoryScopeOf(scope),
    UseInterceptors(TransformationHistoryAuditInterceptor),
  );
