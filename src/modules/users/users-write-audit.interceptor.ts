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
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply } from 'fastify';
import { Observable, tap } from 'rxjs';

import { RbacManageInvariantError } from '@/modules/rbac/rbac-policy-change.service';
import { RbacPolicyUnavailableError } from '@/modules/rbac/rbac-policy-snapshot.service';
import type { AuthenticatedRequest } from '@/modules/rbac/rbac.guard';
import { UPDATE_USER_FIELDS } from './dto/update-user.dto';
import { elapsedMs } from './users-read-audit';
import {
  USERS_WRITE_OPERATION_KEY,
  UsersWriteAuditEvent,
  UsersWriteAuditLogger,
  UsersWriteOperation,
  UsersWriteUnavailableError,
} from './users-write-audit';
import { EmailTakenError, UserNotEditableError } from './users.service';

type UsersWriteRequest = AuthenticatedRequest & {
  params?: Record<string, string | undefined>;
  body?: unknown;
};

/** What the error says about the outcome; `admitted` decides `targetUserId`. */
type Outcome = Pick<UsersWriteAuditEvent, 'result' | 'reason'> & {
  admitted: boolean;
};

/**
 * Logs the outcome of every 1.5 changing request (theory 1.5 §1.5:
 * "successful and rejected PATCH") as `users.write`, and passes the result
 * or the error on unchanged.
 *
 * Interceptors run after the guards and before the body pipes, so this sees
 * the body errors (400, 413, 415), the ownership refusal (403, logged
 * without the target id: the actor was not admitted to it), and every
 * service answer (200/204, 404, 409, 503).
 *
 * Refusals in the guards never get here and are logged there: 400 by
 * `ParamFormatGuard`, 401 by `AccessCheckGuard`, 403 by `CsrfGuard` and
 * `RbacGuard`, 429 as `users.write` by `UsersWriteThrottleGuard`.
 */
@Injectable()
export class UsersWriteAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: UsersWriteAuditLogger,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const operation = this.reflector.get<UsersWriteOperation | undefined>(
      USERS_WRITE_OPERATION_KEY,
      context.getHandler(),
    );
    const http = context.switchToHttp();
    const request = http.getRequest<UsersWriteRequest>();
    const actorUserId = request.user?.id;
    if (!operation || !actorUserId) {
      return next.handle();
    }

    const reply = http.getResponse<FastifyReply>();
    // Already checked by `ParamFormatGuard`, so it can't break a log line.
    const targetUserId = request.params?.userId ?? '';
    const fields =
      operation === 'profile_update' ? sentFieldNames(request.body) : undefined;
    const record = (outcome: Outcome) =>
      this.audit.record({
        operation,
        actorUserId,
        targetUserId: outcome.admitted ? targetUserId : undefined,
        fields,
        result: outcome.result,
        reason: outcome.reason,
        durationMs: elapsedMs(reply),
      });

    return next.handle().pipe(
      tap({
        next: () =>
          record({
            admitted: true,
            result:
              operation === 'photo_clear'
                ? HttpStatus.NO_CONTENT
                : HttpStatus.OK,
          }),
        error: (error: unknown) => record(outcomeOf(error)),
      }),
    );
  }
}

/**
 * The names of the known PATCH fields in the body, in a fixed order. Only
 * names from the allowlist: an unknown key is a string the client chose and
 * could be anything (an email, a token, a fake log line), so it is never
 * logged. Values are never read.
 */
export function sentFieldNames(body: unknown): string[] {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return [];
  }
  return UPDATE_USER_FIELDS.filter((field) => Object.hasOwn(body, field));
}

function outcomeOf(error: unknown): Outcome {
  // Inside the handler a 403 is the ownership or field-rights check.
  if (error instanceof ForbiddenException) {
    return { admitted: false, result: HttpStatus.FORBIDDEN };
  }
  // The `users@update_any` check could not run: not admitted.
  if (error instanceof RbacPolicyUnavailableError) {
    return {
      admitted: false,
      result: HttpStatus.SERVICE_UNAVAILABLE,
      reason: error.category,
    };
  }
  if (error instanceof UsersWriteUnavailableError) {
    return {
      admitted: true,
      result: HttpStatus.SERVICE_UNAVAILABLE,
      reason: error.reason,
    };
  }
  if (error instanceof EmailTakenError) {
    return {
      admitted: true,
      result: HttpStatus.CONFLICT,
      reason: 'email_conflict',
    };
  }
  if (error instanceof UserNotEditableError) {
    return {
      admitted: true,
      result: HttpStatus.CONFLICT,
      reason: 'user_not_editable',
    };
  }
  if (error instanceof RbacManageInvariantError) {
    return {
      admitted: true,
      result: HttpStatus.CONFLICT,
      reason: 'last_rbac_manager',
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
 * Marks a 1.5 changing route: names its operation for the audit line (also
 * read by `UsersWriteThrottleGuard`) and logs the route's outcome.
 */
export const UsersWriteAudit = (operation: UsersWriteOperation) =>
  applyDecorators(
    SetMetadata(USERS_WRITE_OPERATION_KEY, operation),
    UseInterceptors(UsersWriteAuditInterceptor),
  );
