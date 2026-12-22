import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import type { StorageAdapter } from '@/core/storage/storage.types';
import { TransformationPendingArea } from './transformation-pending-area';
import { isSavedResultKey } from './saved-result-key';
import { Transformation } from './transformation.entity';
import type { TransformationStorageStatus } from './transformation.types';

/** A history row about to be deleted, as it was when it was selected. */
export interface RemovableTransformation {
  id: string;
  /** `null` when the row has no saved result. */
  key: string | null;
  storageStatus: TransformationStorageStatus;
}

/** The columns of a `RemovableTransformation`, for the callers' `SELECT`. */
export const REMOVABLE_COLUMNS = `id, stored_file_key AS "key", storage_status AS "storageStatus"`;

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
 */
@Injectable()
export class TransformationRemover {
  constructor(
    @InjectRepository(Transformation)
    private readonly transformationsRepository: Repository<Transformation>,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    private readonly pendingArea: TransformationPendingArea,
  ) {}

  /**
   * `true` when nothing is left of these rows' saved results. `false` at
   * the first place that could not answer; what was deleted before it is
   * simply `not_found` in the next try.
   */
  async deleteSavedObjects(rows: RemovableTransformation[]): Promise<boolean> {
    for (const { key } of rows) {
      if (key !== null && !(await this.deleteSavedObject(key))) {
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
   */
  async deleteSavedObject(key: string): Promise<boolean> {
    try {
      if (isSavedResultKey(key)) {
        const copy = await this.pendingArea.delete(key);
        if (copy.status === 'unavailable') {
          return false;
        }
      }
      const object = await this.storage.delete(key);
      return object.status !== 'unavailable';
    } catch {
      // An adapter should not throw; if it does, the object may still be
      // there. The error may contain the key: drop it.
      return false;
    }
  }
}
