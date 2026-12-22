import { performance } from 'node:perf_hooks';
import { buffer } from 'node:stream/consumers';

import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import {
  StorageCleanupJobReason,
  StorageCleanupJobStatus,
} from '@/core/storage/storage-cleanup-job.types';
import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import type { StorageAdapter } from '@/core/storage/storage.types';
import { TransformationPendingArea } from './transformation-pending-area';
import {
  TransformationStorageAuditLogger,
  type SaveAuditEvent,
} from './transformation-storage-audit.logger';
import { Transformation } from './transformation.entity';
import {
  TransformationStorageErrorCode,
  TransformationStorageStatus,
} from './transformation.types';

/** The name of the interval in the `SchedulerRegistry`. */
export const TRANSFORMATION_SAVE_INTERVAL_NAME = 'transformation-save';

/** What the worker needs from a `pending` row. */
export interface PendingSave {
  id: string;
  /** For the audit log only, like `size`. */
  userId: string;
  key: string;
  /** Bytes of the result. */
  size: number;
  /** Older than `TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS`: the last try. */
  tooOld: boolean;
}

/**
 * What one row ended with, for logs and tests. `retry`: still `pending`.
 * `skipped`: the row was no longer `pending` when the worker came to record
 * its result (deleted, or finished by another instance).
 */
export type SaveOutcome = 'available' | 'retry' | 'error' | 'skipped';

type StoreResult =
  | 'written'
  | 'copy_missing'
  | 'copy_unreadable'
  | 'storage_unavailable';

/** A new job, or the finished job of the same key put back in the queue. */
const REQUEUE_ON_CONFLICT = `ON CONFLICT (object_key) DO UPDATE
       SET status = '${StorageCleanupJobStatus.QUEUED}', attempts = 0,
           last_error_code = NULL, next_attempt_at = now(), updated_at = now()`;

/**
 * Moves saved results from the waiting area to storage (theory 2.4,
 * "Background Saving"). The queue is the `pending` history rows.
 *
 * For each row of a batch, oldest first and one at a time (`write()` takes
 * the whole file in memory):
 *
 * 1. Read the waiting copy and write it to storage under the row's key.
 * 2. Set `available` and the retention deadline.
 * 3. Delete the waiting copy.
 *
 * The order makes a crash at any point safe: until step 2 the row is still
 * `pending` and the copy is still there, so the next run repeats the write
 * under the same key, which replaces the object.
 *
 * Failures:
 * - storage or the waiting folder can't answer → the row stays `pending`.
 *   The rest of the batch is still tried, so one file storage keeps
 *   refusing does not block the files behind it;
 * - the copy is gone, or the row is still failing after
 *   `TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS` → `error`.
 *
 * Several instances may take the same row. No lock is held while storage is
 * called; instead every result is recorded only if the row is still
 * `pending`, so the first one wins and a late one changes nothing.
 *
 * An object no row points at would stay in storage forever, so its key goes
 * to `storage_cleanup_jobs` (1.5), whose worker deletes it with retries.
 * This happens when the row was deleted during the write, and on `error`,
 * where an earlier write may have succeeded without being recorded.
 *
 * Every try writes one audit line (§1.5) with its own duration, except a
 * `skipped` one: whoever changed the row has already logged the outcome. If
 * the outcome can't be recorded in the row, the line says `retry` and the
 * run stops: the row is still `pending`, and the database is likely down.
 */
@Injectable()
export class TransformationSaveWorker implements OnModuleInit {
  private readonly logger = new Logger(TransformationSaveWorker.name);

  /** Stops a slow run from overlapping the next tick in this instance. */
  private running = false;

  constructor(
    @InjectRepository(Transformation)
    private readonly transformationsRepository: Repository<Transformation>,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    private readonly pendingArea: TransformationPendingArea,
    private readonly configService: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
    private readonly audit: TransformationStorageAuditLogger,
  ) {}

  /** Not `@Interval()`: the decorator can't read the config. */
  onModuleInit(): void {
    const interval = setInterval(
      () => void this.tick(),
      this.configService.get('TRANSFORMATION_SAVE_INTERVAL_MS'),
    );
    this.schedulerRegistry.addInterval(
      TRANSFORMATION_SAVE_INTERVAL_NAME,
      interval,
    );
  }

  /** The scheduler entry point. Never throws: the next tick tries again. */
  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await this.runOnce();
    } catch (error) {
      // Usually the database is down; the rows stay `pending`. Only the
      // error class: a driver message may contain the SQL with a key.
      this.logger.error(
        `Transformation save run failed, error=${error instanceof Error ? error.name : 'unknown'}`,
      );
    } finally {
      this.running = false;
    }
  }

  /** One batch. The rows beyond it wait for the next tick. */
  async runOnce(): Promise<SaveOutcome[]> {
    const outcomes: SaveOutcome[] = [];
    for (const row of await this.selectPending()) {
      outcomes.push(await this.process(row));
    }
    return outcomes;
  }

  private async process(row: PendingSave): Promise<SaveOutcome> {
    const startedAt = performance.now();
    const record = (outcome: Pick<SaveAuditEvent, 'result' | 'reason'>): void =>
      this.audit.record({
        action: 'save',
        userId: row.userId,
        transformationId: row.id,
        size: row.size,
        ...outcome,
        durationMs: Math.round(performance.now() - startedAt),
      });

    const onDatabaseError = (): void =>
      record({ result: 'retry', reason: 'database_unavailable' });

    const result = await this.store(row.key);
    if (result === 'written') {
      const outcome = await this.finish(row, onDatabaseError);
      if (outcome === 'available') {
        record({ result: 'success' });
      }
      return outcome;
    }
    // `tooOld` is checked after the try, so even a row that waited through
    // a long outage gets one more chance.
    if (result === 'copy_missing' || row.tooOld) {
      const reason =
        result === 'copy_missing'
          ? TransformationStorageErrorCode.COPY_MISSING
          : TransformationStorageErrorCode.SAVE_TIMED_OUT;
      const outcome = await this.fail(row, reason, onDatabaseError);
      if (outcome === 'error') {
        record({ result: 'error', reason });
      }
      return outcome;
    }
    record({ result: 'retry', reason: result });
    return 'retry';
  }

  /** The database clock, so all instances agree on the age. */
  private selectPending(): Promise<PendingSave[]> {
    return this.transformationsRepository.query<PendingSave[]>(
      `SELECT id, user_id AS "userId", stored_file_key AS "key",
              output_size AS "size",
              completed_at < now() - make_interval(secs => $1::float8 / 1000) AS "tooOld"
       FROM transformations
       WHERE storage_status = 'pending'
       ORDER BY completed_at
       LIMIT $2`,
      [
        this.configService.get('TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS'),
        this.configService.get('TRANSFORMATION_SAVE_BATCH_SIZE'),
      ],
    );
  }

  /**
   * Step 1. A throw (a read error in the middle of the copy, a bug in an
   * adapter) counts as "can't answer now", so it can't stop the batch. Two
   * `try` blocks, so the log tells the local disk from the storage.
   */
  private async store(key: string): Promise<StoreResult> {
    let data: Buffer;
    try {
      const copy = await this.pendingArea.read(key);
      if (copy.status !== 'found') {
        return copy.status === 'not_found' ? 'copy_missing' : 'copy_unreadable';
      }
      data = await buffer(copy.stream);
    } catch {
      return 'copy_unreadable';
    }

    try {
      const { status } = await this.storage.write(key, data);
      return status === 'written' ? 'written' : 'storage_unavailable';
    } catch {
      return 'storage_unavailable';
    }
  }

  /**
   * Steps 2 and 3. `onDatabaseError` is called only when step 2 itself
   * fails, i.e. the row is still `pending`; the error is thrown on.
   */
  private async finish(
    row: PendingSave,
    onDatabaseError: () => void,
  ): Promise<SaveOutcome> {
    // TypeORM returns `[rows, affectedCount]` for a raw `UPDATE`.
    const [, updated] = await this.transformationsRepository
      .query<[unknown[], number]>(
        `UPDATE transformations
       SET storage_status = $3,
           stored_file_until = now() + make_interval(days => $4)
       WHERE id = $1 AND stored_file_key = $2 AND storage_status = 'pending'`,
        [
          row.id,
          row.key,
          TransformationStorageStatus.AVAILABLE,
          this.configService.get('TRANSFORMATION_SAVED_FILE_RETENTION_DAYS'),
        ],
      )
      .catch((error: unknown) => {
        onDatabaseError();
        throw error;
      });
    if (updated === 0) {
      await this.queueCleanupIfUnused(row.key);
    }
    await this.deleteCopy(row);
    return updated === 0 ? 'skipped' : 'available';
  }

  /**
   * Gives up on a row. One statement, because the update clears the key:
   * without the cleanup job nothing would remember the object any more.
   * `onDatabaseError`: as in `finish`.
   */
  private async fail(
    row: PendingSave,
    code: TransformationStorageErrorCode,
    onDatabaseError: () => void,
  ): Promise<SaveOutcome> {
    // Rows, not `[rows, count]`: the statement itself is an `INSERT`.
    const jobs = await this.transformationsRepository
      .query<unknown[]>(
        `WITH failed AS (
         UPDATE transformations
         SET storage_status = $3, stored_file_key = NULL,
             storage_error_code = $4
         WHERE id = $1 AND stored_file_key = $2 AND storage_status = 'pending'
         RETURNING id
       )
       INSERT INTO storage_cleanup_jobs (object_key, reason)
       SELECT $2, $5::storage_cleanup_job_reason FROM failed
       ${REQUEUE_ON_CONFLICT}
       RETURNING id`,
        [
          row.id,
          row.key,
          TransformationStorageStatus.ERROR,
          code,
          StorageCleanupJobReason.ORPHAN_UPLOAD,
        ],
      )
      .catch((error: unknown) => {
        onDatabaseError();
        throw error;
      });
    await this.deleteCopy(row);
    return jobs.length === 0 ? 'skipped' : 'error';
  }

  /**
   * The object was written, but the row is not `pending` any more. If
   * another instance made it `available`, the object is in use and stays.
   */
  private async queueCleanupIfUnused(key: string): Promise<void> {
    await this.transformationsRepository.query(
      `INSERT INTO storage_cleanup_jobs (object_key, reason)
       SELECT $1, $2::storage_cleanup_job_reason
       WHERE NOT EXISTS (
         SELECT 1 FROM transformations WHERE stored_file_key = $1
       )
       ${REQUEUE_ON_CONFLICT}`,
      [key, StorageCleanupJobReason.ORPHAN_UPLOAD],
    );
  }

  /** The result is already recorded, so a failure here is only logged. */
  private async deleteCopy(row: PendingSave): Promise<void> {
    try {
      const { status } = await this.pendingArea.delete(row.key);
      if (status !== 'unavailable') {
        return;
      }
    } catch {
      // Not a saved-result key: there is no copy to delete.
    }
    this.logger.warn(
      `Transformation save copy was not deleted, transformationId=${row.id}`,
    );
  }
}
