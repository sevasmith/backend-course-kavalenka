import { Injectable, Logger } from '@nestjs/common';

import { currentRequestId } from '@/core/logging/request-context';
import { formatAuditEvent } from '@/modules/rbac/rbac-audit.logger';
import type { TransformationStorageErrorCode } from './transformation.types';

/**
 * How an action on a saved result ended:
 * - `success`: saved, sent completely, or deleted;
 * - `retry`: something could not answer; a later background run tries again;
 * - `refused`: the client got a 4xx, there was nothing to download;
 * - `aborted`: the client disconnected before it had the whole file;
 * - `error`: it failed for good.
 */
export type TransformationStorageResult =
  | 'success'
  | 'retry'
  | 'refused'
  | 'aborted'
  | 'error';

/** What every event has. */
interface StorageAuditBase {
  transformationId?: string;
  /** Bytes of the saved result, when they are known. */
  size?: number;
  durationMs?: number;
}

/**
 * Why a save has to be tried again:
 * - `storage_unavailable`: storage did not take the file;
 * - `copy_unreadable`: the waiting copy on the local disk can't be read now;
 * - `copy_size_mismatch`: the waiting copy is not `output_size` bytes long;
 * - `database_unavailable`: the outcome could not be recorded in the row.
 */
export type SaveRetryReason =
  | 'storage_unavailable'
  | 'copy_unreadable'
  | 'copy_size_mismatch'
  | 'database_unavailable';

/** One try to move a result into storage. */
export interface SaveAuditEvent extends StorageAuditBase {
  action: 'save';
  userId: string;
  result: Extract<TransformationStorageResult, 'success' | 'retry' | 'error'>;
  reason?: TransformationStorageErrorCode | SaveRetryReason;
}

/**
 * Why a download did not end with the whole file. Fixed names only. The
 * 503 ones come from `TransformationDownloadUnavailableError`; besides them:
 * - `invalid_params`: `itemId` or `userId` is in a wrong format (400);
 * - `target_lookup`: the admin target could not be looked up (503);
 * - `storage_stream`: storage failed while the file was being sent;
 * - `internal_error`: anything unexpected (500).
 */
export type DownloadAuditReason =
  | 'invalid_params'
  | 'not_found'
  | 'file_not_ready'
  | 'database'
  | 'storage'
  | 'object_missing'
  | 'size_mismatch'
  | 'unknown_format'
  | 'target_lookup'
  | 'storage_stream'
  | 'internal_error';

/** One download request that passed the guards. */
export interface DownloadAuditEvent extends StorageAuditBase {
  action: 'download';
  scope?: 'self' | 'admin';
  /** Admin only: who downloads. For Self it is the owner. */
  actorUserId?: string;
  /** The owner in the URL (Admin) or the caller (Self). */
  userId?: string;
  result: Exclude<TransformationStorageResult, 'retry'>;
  reason?: DownloadAuditReason;
}

/** Why a saved result is deleted. */
export type SavedFileDeleteCause =
  /** Its own deadline passed (2.4). */
  | 'file_retention'
  /** Its history row is too old (2.3). */
  | 'history_retention'
  /** The owner's account is being deleted (1.6). */
  | 'user_deletion';

/** One try to delete a saved result. */
export interface DeleteAuditEvent extends StorageAuditBase {
  action: 'delete';
  cause: SavedFileDeleteCause;
  /** Never written for `user_deletion`, see `record()`. */
  userId?: string;
  result: Extract<TransformationStorageResult, 'success' | 'retry'>;
  /** `already_missing` also marks a repeat after a crash. */
  reason?: 'already_missing' | 'storage_unavailable';
}

/**
 * Ids, fixed names and numbers only (theory 2.4 §1.5). There is no field
 * for the contents, original name, storage key, path, bucket, cookie or an
 * error, so none of them can be logged by accident.
 */
export type TransformationStorageAuditEvent =
  | SaveAuditEvent
  | DownloadAuditEvent
  | DeleteAuditEvent;

/**
 * The audit log of saved results (theory 2.4 §1.5), e.g.
 * `transformation.storage action=download scope=admin actorUserId=...
 * userId=... transformationId=... size=19 result=success durationMs=12
 * requestId=...`.
 *
 * The background jobs have no request, so their lines have no `requestId`.
 */
@Injectable()
export class TransformationStorageAuditLogger {
  private readonly logger = new Logger('TransformationStorageAudit');

  record(event: TransformationStorageAuditEvent): void {
    const line = formatAuditEvent('transformation.storage', {
      action: event.action,
      cause: event.action === 'delete' ? event.cause : undefined,
      scope: event.action === 'download' ? event.scope : undefined,
      actorUserId: event.action === 'download' ? event.actorUserId : undefined,
      // 1.6 §1.5 forbids user ids in the logs of a user deletion. Dropped
      // here, where the line is built, so no caller can forget it.
      userId:
        event.action === 'delete' && event.cause === 'user_deletion'
          ? undefined
          : event.userId,
      transformationId: event.transformationId,
      size: event.size,
      result: event.result,
      reason: event.reason,
      durationMs: event.durationMs,
      requestId: currentRequestId(),
    });

    if (event.result === 'success') {
      this.logger.log(line);
    } else if (event.result === 'error') {
      this.logger.error(line);
    } else {
      this.logger.warn(line);
    }
  }
}
