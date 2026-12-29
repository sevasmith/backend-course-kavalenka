import { AsyncResource } from 'node:async_hooks';

import {
  applyDecorators,
  BadRequestException,
  CallHandler,
  ConflictException,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  NotFoundException,
  StreamableFile,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply } from 'fastify';
import { Observable, tap } from 'rxjs';

import { safeEntityId } from '@/modules/rbac/rbac-audit.logger';
import {
  elapsedMs,
  UsersReadUnavailableError,
} from '@/modules/users/users-read-audit';
import {
  TransformationStorageAuditLogger,
  type DownloadAuditEvent,
} from '../transformation-storage-audit.logger';
import { TransformationDownloadUnavailableError } from './transformation-download.service';
import {
  auditSubject,
  TransformationHistoryRequest,
  TransformationHistoryScope,
  TransformationHistoryScopeOf,
} from './transformation-history-audit';

type Outcome = Pick<DownloadAuditEvent, 'result' | 'reason'>;

/**
 * Logs both download routes (theory 2.4 §1.5), one line per request, and
 * passes the file or the error on unchanged.
 *
 * An error is logged when it is thrown. A file is logged only when the
 * response is over, because returning it says nothing about the transfer:
 * - `success`: the server handed the last byte to the operating system.
 *   HTTP can't tell whether the client also kept it;
 * - `aborted`: the connection closed earlier;
 * - `error` / `storage_stream`: storage failed in the middle.
 *
 * `durationMs` runs from the arrival of the request to that moment, so for
 * a file it includes the transfer. `size` is the size of the whole file,
 * for an aborted download too.
 *
 * Refusals in the guards never get here and are logged there: 401 by
 * `AccessCheckGuard`, 403 by `RbacGuard`.
 */
@Injectable()
export class TransformationDownloadAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly audit: TransformationStorageAuditLogger,
    private readonly reflector: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<TransformationHistoryRequest>();
    const actorUserId = request.user?.id;
    if (!actorUserId) {
      return next.handle();
    }

    const reply = http.getResponse<FastifyReply>();
    const { scope, targetUserId } = auditSubject(
      context,
      this.reflector,
      request,
    );
    const record = (outcome: Outcome, size?: number) =>
      this.audit.record({
        action: 'download',
        scope,
        ...(scope === 'admin'
          ? { actorUserId, userId: targetUserId?.toLowerCase() }
          : { userId: actorUserId }),
        // Lowercase, as the other lines have it: the URL accepts both.
        transformationId: safeEntityId(request.params?.itemId)?.toLowerCase(),
        size,
        ...outcome,
        durationMs: elapsedMs(reply),
      });

    return next.handle().pipe(
      tap({
        next: (body: unknown) => {
          if (body instanceof StreamableFile) {
            const size = body.getHeaders().length;
            whenSent(reply, body, (outcome) => record(outcome, size));
          }
        },
        error: (error: unknown) => record(outcomeOf(error)),
      }),
    );
  }
}

/** Calls `done` once, when the response is over, however it ended. */
function whenSent(
  reply: FastifyReply,
  file: StreamableFile,
  done: (outcome: Outcome) => void,
): void {
  const response = reply.raw;
  let storageFailed = false;
  file.getStream().once('error', () => (storageFailed = true));

  // `bind` keeps the request context: the event comes from the socket, and
  // without it the line would have no `requestId`.
  const onClose = AsyncResource.bind(() => {
    if (storageFailed) {
      done({ result: 'error', reason: 'storage_stream' });
    } else {
      done({ result: response.writableFinished ? 'success' : 'aborted' });
    }
  });

  // The client may have left while the file was being opened; `close` has
  // then already happened and will not come again.
  if (response.destroyed) {
    onClose();
  } else {
    // Always the last event, after a full response and a broken one.
    response.once('close', onClose);
  }
}

function outcomeOf(error: unknown): Outcome {
  // The only 400 of these routes: an id in a wrong format.
  if (error instanceof BadRequestException) {
    return { result: 'refused', reason: 'invalid_params' };
  }
  if (error instanceof NotFoundException) {
    return { result: 'refused', reason: 'not_found' };
  }
  // The only 409 of these routes.
  if (error instanceof ConflictException) {
    return { result: 'refused', reason: 'file_not_ready' };
  }
  if (error instanceof TransformationDownloadUnavailableError) {
    return { result: 'error', reason: error.reason };
  }
  if (error instanceof UsersReadUnavailableError) {
    return { result: 'error', reason: 'target_lookup' };
  }
  return { result: 'error', reason: 'internal_error' };
}

/** Marks a download route with its scope and logs its outcome. */
export const TransformationDownloadAudit = (
  scope: TransformationHistoryScope,
) =>
  applyDecorators(
    TransformationHistoryScopeOf(scope),
    UseInterceptors(TransformationDownloadAuditInterceptor),
  );
