import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { Transformation } from '../transformation.entity';

/** The name of the interval in the `SchedulerRegistry`. */
export const HISTORY_RETENTION_INTERVAL_NAME =
  'transformation-history-retention';

/** The name of the one-off startup run in the `SchedulerRegistry`. */
export const HISTORY_RETENTION_STARTUP_TIMEOUT_NAME =
  'transformation-history-retention-startup';

/**
 * How long after startup the first run starts. Not at once: startup and
 * readiness stay fast, and the instances of a rolling deploy don't all hit
 * the database in the same second.
 */
export const HISTORY_RETENTION_STARTUP_DELAY_MS = 60 * 1000;

/** What one run did, for logs and tests. Counts only, never ids. */
export interface HistoryRetentionResult {
  /** History rows this run deleted. */
  deleted: number;
  /** Batches this run selected, the last (short or empty) one included. */
  batches: number;
  /**
   * `true` when the run stopped before the old rows ran out: a saved
   * object could not be deleted (2.4). The rest waits for the next run.
   */
  stopped: boolean;
}

/**
 * Deletes history rows older than the retention period (theory 2.3,
 * "Retention"; plan 2.3, Note 3).
 *
 * Each run repeats one batch until a batch comes back short:
 *
 * 1. Select up to `TRANSFORMATION_HISTORY_CLEANUP_BATCH_SIZE` ids with
 *    `created_at < now() - TRANSFORMATION_HISTORY_RETENTION_DAYS`, oldest
 *    first. The database clock, not the app clock, so all instances agree
 *    on what is old.
 * 2. Delete their saved objects first (2.4 fills this in), the same order
 *    as `TransformationsEraser`: the row is the only record of the object
 *    key, so deleting the row first and then failing on the object would
 *    leave a file no retry could find.
 * 3. Delete the rows by id.
 *
 * Several instances: each runs its own timer, and two may select the same
 * batch. That is safe because every step is idempotent: a missing object
 * counts as deleted, and deleting a row that is already gone affects 0
 * rows. The cost is some repeated work, once a day, which is cheaper than
 * a lock held while storage is called.
 *
 * The interval comes from the config, so it is registered in
 * `onModuleInit`: the `@Interval()` decorator only takes a constant.
 * `ScheduleModule` clears every registered timer on shutdown.
 *
 * A first run also starts `HISTORY_RETENTION_STARTUP_DELAY_MS` after
 * startup. With only the 24-hour interval, an app restarted more often
 * than once a day would never clean up (theory 2.3, "Old records are not
 * deleted: the retention job is not running").
 */
@Injectable()
export class TransformationHistoryRetentionWorker implements OnModuleInit {
  private readonly logger = new Logger(
    TransformationHistoryRetentionWorker.name,
  );

  /** Stops a slow run from overlapping the next tick in this instance. */
  private running = false;

  constructor(
    @InjectRepository(Transformation)
    private readonly transformationsRepository: Repository<Transformation>,
    private readonly configService: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
  ) {}

  onModuleInit(): void {
    const intervalMs = this.configService.get(
      'TRANSFORMATION_HISTORY_CLEANUP_INTERVAL_MS',
    );
    const interval = setInterval(() => void this.tick(), intervalMs);
    this.schedulerRegistry.addInterval(
      HISTORY_RETENTION_INTERVAL_NAME,
      interval,
    );

    // Through `tick()` too: if the interval fires while this run is still
    // going, the `running` flag skips it.
    const startup = setTimeout(
      () => void this.tick(),
      HISTORY_RETENTION_STARTUP_DELAY_MS,
    );
    this.schedulerRegistry.addTimeout(
      HISTORY_RETENTION_STARTUP_TIMEOUT_NAME,
      startup,
    );
  }

  /**
   * The scheduler entry point. Never throws: the timer would only print
   * the error, and the next tick tries again anyway.
   */
  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    const startedAt = Date.now();
    try {
      const result = await this.runOnce();
      // Counts only: never ids, user ids or SQL.
      this.logger.log(
        `Transformation history retention done, deleted=${result.deleted}, batches=${result.batches}, stopped=${result.stopped}, durationMs=${Date.now() - startedAt}`,
      );
    } catch (error) {
      // Usually the database is down: the old rows stay and the next run
      // deletes them. Only the error class: a driver message may contain
      // the SQL.
      this.logger.error(
        `Transformation history retention failed, error=${error instanceof Error ? error.name : 'unknown'}`,
      );
    } finally {
      this.running = false;
    }
  }

  /** One run: batches until there are no old rows left. */
  async runOnce(): Promise<HistoryRetentionResult> {
    const batchSize = this.configService.get(
      'TRANSFORMATION_HISTORY_CLEANUP_BATCH_SIZE',
    );
    const result: HistoryRetentionResult = {
      deleted: 0,
      batches: 0,
      stopped: false,
    };

    for (;;) {
      const ids = await this.selectExpiredBatch(batchSize);
      result.batches += 1;
      if (ids.length === 0) {
        return result;
      }

      if (!(await this.deleteSavedObjects(ids))) {
        // Storage is down: keep the rows, they still point at the objects.
        result.stopped = true;
        this.logger.warn(
          'Transformation history retention stopped, reason=storage_unavailable',
        );
        return result;
      }

      result.deleted += await this.deleteRows(ids);

      // A short batch was the last one. Rows that only now got old are
      // left for the next run, so a run always ends.
      if (ids.length < batchSize) {
        return result;
      }
    }
  }

  /**
   * The ids of the oldest rows past the retention period. `make_interval`
   * keeps the number of days a parameter, not part of the SQL text.
   *
   * Ordered by `created_at` only: the `IDX_transformations_created_at`
   * index then returns rows already in order and stops at the `LIMIT`.
   * Adding `id` would force a sort of every old row, and the order of rows
   * with the same time does not matter for a deletion.
   */
  private async selectExpiredBatch(batchSize: number): Promise<string[]> {
    const retentionDays = this.configService.get(
      'TRANSFORMATION_HISTORY_RETENTION_DAYS',
    );
    const rows = await this.transformationsRepository.query<{ id: string }[]>(
      `SELECT id FROM transformations
       WHERE created_at < now() - make_interval(days => $1)
       ORDER BY created_at
       LIMIT $2`,
      [retentionDays, batchSize],
    );
    return rows.map((row) => row.id);
  }

  /**
   * Step 2: delete the saved objects of these rows. `true` when they are
   * all gone.
   *
   * 2.3 has no saved results: `save=true` and the storage columns come
   * with 2.4. 2.4 fills this in: read the stored keys of these rows, call
   * `StorageAdapter.delete()` for each, treat `not_found` as deleted
   * (theory 2.3: "the absence of the object is considered an already
   * completed cleanup") and `unavailable` as `false`.
   */
  private deleteSavedObjects(ids: string[]): Promise<boolean> {
    void ids;
    return Promise.resolve(true);
  }

  /** Step 3. Returns the rows this instance actually deleted. */
  private async deleteRows(ids: string[]): Promise<number> {
    // TypeORM returns `[rows, affectedCount]` for a raw `DELETE`.
    const [, deleted] = await this.transformationsRepository.query<
      [unknown[], number]
    >(`DELETE FROM transformations WHERE id = ANY($1::uuid[])`, [ids]);
    return deleted;
  }
}
