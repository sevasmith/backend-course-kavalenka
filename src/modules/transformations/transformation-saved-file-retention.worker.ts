import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { TransformationRemover } from './transformation-remover';
import { Transformation } from './transformation.entity';
import {
  TransformationStorageErrorCode,
  TransformationStorageStatus,
} from './transformation.types';

/** The name of the interval in the `SchedulerRegistry`. */
export const SAVED_FILE_RETENTION_INTERVAL_NAME =
  'transformation-saved-file-retention';

/** The name of the one-off startup run in the `SchedulerRegistry`. */
export const SAVED_FILE_RETENTION_STARTUP_TIMEOUT_NAME =
  'transformation-saved-file-retention-startup';

/**
 * How long after startup the first run starts. Without it, an app restarted
 * more often than once a day would never clean up. A bit later than the
 * history retention (60 s), so the two don't start together.
 */
export const SAVED_FILE_RETENTION_STARTUP_DELAY_MS = 90 * 1000;

/** What the worker needs from an expired row. */
interface ExpiredFile {
  id: string;
  key: string;
}

/** What one run did, for logs and tests. Counts only, never ids or keys. */
export interface SavedFileRetentionResult {
  /** Rows whose file is gone and whose storage fields this run cleared. */
  expired: number;
  /** Batches this run selected, the last (short or empty) one included. */
  batches: number;
  /** `true` when storage was unavailable; the rest waits for the next run. */
  stopped: boolean;
}

/**
 * Deletes saved results whose retention deadline has passed (theory 2.4
 * §1.3.5). The history row itself stays; `TransformationHistoryRetentionWorker`
 * deletes it later.
 *
 * Each run repeats one batch until a batch comes back short:
 *
 * 1. Select expired files, oldest deadline first.
 * 2. Delete each object from storage, and its waiting copy if one is still
 *    there: the save worker may have crashed before deleting it, and after
 *    step 3 nothing knows the key. A missing file counts as deleted.
 * 3. Clear the storage fields of the rows whose object is gone.
 *
 * The order matters: the row is the only record of the key, so clearing it
 * first and then failing on the object would leave a file no retry could
 * find. After a crash between 2 and 3 the next run gets `not_found` and
 * finishes the job.
 *
 * Several instances may select the same batch. No lock is held while
 * storage is called: deleting twice is harmless, and the update only
 * touches rows that are still `available`.
 *
 * The row ends as `error` / `expired` (plan 2.4, Note 3): the course docs
 * name no status for it, and `available` without a key is not allowed.
 */
@Injectable()
export class TransformationSavedFileRetentionWorker implements OnModuleInit {
  private readonly logger = new Logger(
    TransformationSavedFileRetentionWorker.name,
  );

  /** Stops a slow run from overlapping the next tick in this instance. */
  private running = false;

  constructor(
    @InjectRepository(Transformation)
    private readonly transformationsRepository: Repository<Transformation>,
    private readonly remover: TransformationRemover,
    private readonly configService: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
  ) {}

  /** Not `@Interval()`: the decorator can't read the config. */
  onModuleInit(): void {
    this.schedulerRegistry.addInterval(
      SAVED_FILE_RETENTION_INTERVAL_NAME,
      setInterval(
        () => void this.tick(),
        this.configService.get('TRANSFORMATION_SAVED_FILE_CLEANUP_INTERVAL_MS'),
      ),
    );
    this.schedulerRegistry.addTimeout(
      SAVED_FILE_RETENTION_STARTUP_TIMEOUT_NAME,
      setTimeout(() => void this.tick(), SAVED_FILE_RETENTION_STARTUP_DELAY_MS),
    );
  }

  /** The scheduler entry point. Never throws: the next tick tries again. */
  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    const startedAt = Date.now();
    try {
      const result = await this.runOnce();
      this.logger.log(
        `Transformation saved-file retention done, expired=${result.expired}, batches=${result.batches}, stopped=${result.stopped}, durationMs=${Date.now() - startedAt}`,
      );
    } catch (error) {
      // Usually the database is down. Only the error class: a driver
      // message may contain the SQL.
      this.logger.error(
        `Transformation saved-file retention failed, error=${error instanceof Error ? error.name : 'unknown'}`,
      );
    } finally {
      this.running = false;
    }
  }

  /** One run: batches until there are no expired files left. */
  async runOnce(): Promise<SavedFileRetentionResult> {
    const batchSize = this.configService.get(
      'TRANSFORMATION_SAVED_FILE_CLEANUP_BATCH_SIZE',
    );
    const result: SavedFileRetentionResult = {
      expired: 0,
      batches: 0,
      stopped: false,
    };

    for (;;) {
      const files = await this.selectExpiredBatch(batchSize);
      result.batches += 1;

      const deletedIds = await this.deleteObjects(files);
      // Also after a failure: the objects before it are already gone.
      if (deletedIds.length > 0) {
        result.expired += await this.clearStorageFields(deletedIds);
      }

      if (deletedIds.length < files.length) {
        result.stopped = true;
        this.logger.warn(
          'Transformation saved-file retention stopped, reason=storage_unavailable',
        );
        return result;
      }
      if (files.length < batchSize) {
        return result;
      }
    }
  }

  /**
   * Step 1. The deadline was set by the database clock, so it is compared
   * with it too, the same way as in the download. Only `available` rows
   * have a deadline (`CHK_transformations_storage_state`).
   */
  private selectExpiredBatch(batchSize: number): Promise<ExpiredFile[]> {
    return this.transformationsRepository.query<ExpiredFile[]>(
      `SELECT id, stored_file_key AS "key"
       FROM transformations
       WHERE stored_file_until <= now()
       ORDER BY stored_file_until
       LIMIT $1`,
      [batchSize],
    );
  }

  /**
   * Step 2, one at a time. Returns the ids whose object is gone, and stops
   * at the first failure: the next calls would most likely fail too.
   */
  private async deleteObjects(files: ExpiredFile[]): Promise<string[]> {
    const deletedIds: string[] = [];
    for (const { id, key } of files) {
      if (!(await this.remover.deleteSavedObject(key))) {
        break;
      }
      deletedIds.push(id);
    }
    return deletedIds;
  }

  /** Step 3. Returns the rows this instance actually changed. */
  private async clearStorageFields(ids: string[]): Promise<number> {
    // TypeORM returns `[rows, affectedCount]` for a raw `UPDATE`.
    const [, updated] = await this.transformationsRepository.query<
      [unknown[], number]
    >(
      `UPDATE transformations
       SET storage_status = $2, stored_file_key = NULL,
           stored_file_until = NULL, storage_error_code = $3
       WHERE id = ANY($1::uuid[]) AND storage_status = 'available'`,
      [
        ids,
        TransformationStorageStatus.ERROR,
        TransformationStorageErrorCode.EXPIRED,
      ],
    );
    return updated;
  }
}
