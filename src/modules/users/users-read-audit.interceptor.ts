import {
  applyDecorators,
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NestInterceptor,
  SetMetadata,
  StreamableFile,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply } from 'fastify';
import { Observable, tap } from 'rxjs';

import { RbacPolicyUnavailableError } from '@/modules/rbac/rbac-policy-snapshot.service';
import type { AuthenticatedRequest } from '@/modules/rbac/rbac.guard';
import {
  USERS_READ_OPERATION_KEY,
  UsersReadAuditEvent,
  UsersReadAuditLogger,
  UsersReadOperation,
  elapsedMs,
  UsersReadUnavailableError,
} from './users-read-audit';
import { readScope } from './users-read-throttle.guard';

type UsersReadRequest = AuthenticatedRequest & {
  params?: Record<string, string | undefined>;
};

/** What the error says about the outcome; `admitted` decides `targetUserId`. */
type Outcome = Pick<UsersReadAuditEvent, 'result' | 'reason'> & {
  admitted: boolean;
};

/**
 * Logs the outcome of a 1.4 read (theory 1.4 §1.5) and passes the result or
 * the error on unchanged.
 *
 * Interceptors run after the guards, so this sees what the handler decides:
 * - 200 for someone else's data (own reads are routine and not logged);
 * - 403 `ownership_denied` (no `users@read_any`), without the target id;
 * - an RBAC outage during that check (503), without the target id;
 * - 404 after admission, and 503 from the DB or storage, with the target id;
 * - a storage error while the photo is streamed (`storage_stream`), own
 *   reads too: it happens after the handler returned.
 *
 * Refusals in the guards never get here and are logged there:
 * 400 by `ParamFormatGuard`, 401 by `AccessCheckGuard`, 403
 * `permission_denied` (no `users@read`) as `rbac.access.denied` by
 * `RbacGuard`, 429 as `users.read` by `UsersReadThrottleGuard`.
 */
@Injectable()
export class UsersReadAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: UsersReadAuditLogger,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const operation = this.reflector.get<UsersReadOperation | undefined>(
      USERS_READ_OPERATION_KEY,
      context.getHandler(),
    );
    const http = context.switchToHttp();
    const request = http.getRequest<UsersReadRequest>();
    const actorUserId = request.user?.id;
    if (!operation || !actorUserId) {
      return next.handle();
    }

    const reply = http.getResponse<FastifyReply>();
    // Already checked by `ParamFormatGuard` (letters, digits, `_`, `-`),
    // so it can't break a log line.
    const targetUserId = request.params?.userId ?? '';
    const scope = readScope(actorUserId, targetUserId);
    const record = (outcome: Outcome) =>
      this.audit.record({
        operation,
        scope,
        actorUserId,
        targetUserId: outcome.admitted ? targetUserId : undefined,
        result: outcome.result,
        reason: outcome.reason,
        durationMs: elapsedMs(reply),
      });

    return next.handle().pipe(
      tap({
        next: (body: unknown) => {
          if (scope === 'foreign') {
            record({ admitted: true, result: HttpStatus.OK });
          }
          if (body instanceof StreamableFile) {
            // The handler is done, but the bytes are still on their way:
            // storage can fail mid-transfer (a dropped S3 connection, a disk
            // error). The client then gets a cut-off body, and without this
            // the log would show only a success.
            body.getStream().once('error', () =>
              record({
                admitted: true,
                result: streamFailureStatus(reply),
                reason: 'storage_stream',
              }),
            );
          }
        },
        error: (error: unknown) => record(outcomeOf(error)),
      }),
    );
  }
}

/**
 * What the client got when the stream failed: once the headers are out the
 * status can't change (200 and a cut-off body); before that, Fastify answers
 * with its own 500.
 */
function streamFailureStatus(reply: FastifyReply | undefined): number {
  return reply?.raw?.headersSent
    ? HttpStatus.OK
    : HttpStatus.INTERNAL_SERVER_ERROR;
}

function outcomeOf(error: unknown): Outcome {
  // The only 403 inside the handler: the ownership check said no.
  if (error instanceof ForbiddenException) {
    return { admitted: false, result: HttpStatus.FORBIDDEN };
  }
  // The ownership check could not run, so the actor was not admitted.
  if (error instanceof RbacPolicyUnavailableError) {
    return {
      admitted: false,
      result: HttpStatus.SERVICE_UNAVAILABLE,
      reason: error.category,
    };
  }
  if (error instanceof UsersReadUnavailableError) {
    return {
      admitted: true,
      result: HttpStatus.SERVICE_UNAVAILABLE,
      reason: error.reason,
    };
  }
  return {
    admitted: true,
    result:
      error instanceof HttpException
        ? error.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR,
  };
}

/**
 * Marks a 1.4 read route: names its operation for the audit line (also read
 * by `UsersReadThrottleGuard`) and logs the route's outcome.
 */
export const UsersReadAudit = (operation: UsersReadOperation) =>
  applyDecorators(
    SetMetadata(USERS_READ_OPERATION_KEY, operation),
    UseInterceptors(UsersReadAuditInterceptor),
  );
