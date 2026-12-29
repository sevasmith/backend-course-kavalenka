import { performance } from 'node:perf_hooks';

import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import type {
  StorageAdapter,
  StorageDeleteResult,
} from '@/core/storage/storage.types';
import { TransformationPendingArea } from './transformation-pending-area';
import { isSavedResultKey } from './saved-result-key';
import {
  TransformationStorageAuditLogger,
  type SavedFileDeleteCause,
} from './transformation-storage-audit.logger';
import { Transformation } from './transformation.entity';
import type { TransformationStorageStatus } from './transformation.types';

/** A saved result to delete. All but the key is for the audit log. */
export interface SavedFile {
  id: string;
  userId: string;
  key: string;
  /** Bytes. */
  size?: number;
}

/** The columns of a `SavedFile`, for the callers' `SELECT`. */
export const SAVED_FILE_COLUMNS = `id, user_id AS "userId", stored_file_key AS "key", output_size AS "size"`;

/** A history row about to be deleted, as it was when it was selected. */
export interface RemovableTransformation {
  id: string;
  userId: string;
  /** `null` when the row has no saved result. */
  key: string | null;
  /** `null` when the attempt failed; it then has no saved result either. */
  size: number | null;
  storageStatus: TransformationStorageStatus;
}

/** The columns of a `RemovableTransformation`, for the callers' `SELECT`. */
export const REMOVABLE_COLUMNS = `${SAVED_FILE_COLUMNS}, storage_status AS "storageStatus"`;

/** What the audit line says about each storage answer. */
const DELETE_OUTCOME = {
  found: { result: 'success' },
  not_found: { result: 'success', reason: 'already_missing' },
  unavailable: { result: 'retry', reason: 'storage_unavailable' },
} as const;

/**
 * Deletes history rows together with their saved results (2.4 §1.3.5).
 * Shared by the user deletion (`TransformationsEraser`) and the history
 * retention (`TransformationHistoryRetentionWorker`), which differ only in
 * the rows they select. The saved-file retention keeps the rows and uses
 * only `deleteSavedObject`.
 *
 * Call `deleteSavedObjects` first and `deleteRows` only if it returned
 * `true`: the row is the only record of the key, so deleting it first and
 * then failing on the object would leave a file no retry could find.
 *
 * Every try to delete a saved result writes one audit line (§1.5), right
 * after the storage call and not after the row is gone: the file is what the
 * line is about. If the row then can't be changed, the next run logs the
 * same file again, with `reason=already_missing`.
 */
@Injectable()
export class TransformationRemover {
  constructor(
    @InjectRepository(Transformation)
    private readonly transformationsRepository: Repository<Transformation>,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    private readonly pendingArea: TransformationPendingArea,
    private readonly audit: TransformationStorageAuditLogger,
  ) {}

  /**
   * `true` when nothing is left of these rows' saved results. `false` at
   * the first place that could not answer; what was deleted before it is
   * simply `not_found` in the next try.
   */
  async deleteSavedObjects(
    rows: RemovableTransformation[],
    cause: SavedFileDeleteCause,
  ): Promise<boolean> {
    for (const { id, userId, key, size } of rows) {
      if (key === null) {
        continue;
      }
      const file = { id, userId, key, size: size ?? undefined };
      if (!(await this.deleteSavedObject(file, cause))) {
        return false;
      }
    }
    return true;
  }

  /**
   * Deletes the rows whose storage status is still the one that was
   * selected. Returns how many.
   *
   * The save worker may turn a `pending` row `available` after its key was
   * deleted here, which means it has just written the object again. Such a
   * row stays, so the caller's next batch deletes that object too. If the
   * row is deleted first, the save worker finds it missing and queues its
   * object for cleanup itself.
   */
  async deleteRows(rows: RemovableTransformation[]): Promise<number> {
    // TypeORM returns `[rows, affectedCount]` for a raw `DELETE`.
    const [, deleted] = await this.transformationsRepository.query<
      [unknown[], number]
    >(
      `DELETE FROM transformations AS t
       USING unnest($1::uuid[], $2::transformation_storage_status[])
         AS seen (id, storage_status)
       WHERE t.id = seen.id AND t.storage_status = seen.storage_status`,
      [rows.map(({ id }) => id), rows.map((row) => row.storageStatus)],
    );
    return deleted;
  }

  /**
   * Deletes one saved result; `true` when nothing is left of it. A missing
   * file counts as deleted.
   *
   * Both places are cleaned whatever the status is: the object of a
   * `pending` row may already be written but not recorded, and the copy of
   * an `available` one may have survived a failed delete. The copy goes
   * first, so the save worker can't start writing it again in between.
   *
   * A copy in another instance's waiting folder can't be reached from here.
   * That instance's save worker deletes it once its row is gone
   * (`ORPHAN_COPY_MIN_AGE_MS`), with the object if it wrote one meanwhile.
   */
  async deleteSavedObject(
    file: SavedFile,
    cause: SavedFileDeleteCause,
  ): Promise<boolean> {
    const startedAt = performance.now();
    const status = await this.deleteEverywhere(file.key);
    this.audit.record({
      action: 'delete',
      cause,
      userId: file.userId,
      transformationId: file.id,
      size: file.size,
      ...DELETE_OUTCOME[status],
      durationMs: Math.round(performance.now() - startedAt),
    });
    return status !== 'unavailable';
  }

  /** `found` when the copy, the object or both existed. */
  private async deleteEverywhere(
    key: string,
  ): Promise<StorageDeleteResult['status']> {
    try {
      let copyFound = false;
      if (isSavedResultKey(key)) {
        const copy = await this.pendingArea.delete(key);
        if (copy.status === 'unavailable') {
          return 'unavailable';
        }
        copyFound = copy.status === 'found';
      }
      const { status } = await this.storage.delete(key);
      return copyFound && status === 'not_found' ? 'found' : status;
    } catch {
      // An adapter should not throw; if it does, the object may still be
      // there. The error may contain the key: drop it.
      return 'unavailable';
    }
  }
}
