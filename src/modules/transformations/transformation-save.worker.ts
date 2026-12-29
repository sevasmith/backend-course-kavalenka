import { performance } from 'node:perf_hooks';

import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import {
  StorageCleanupJobReason,
  StorageCleanupJobStatus,
} from '@/core/storage/storage-cleanup-job.types';
import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import type {
  StorageAdapter,
  StorageReadResult,
} from '@/core/storage/storage.types';
import { TransformationPendingArea } from './transformation-pending-area';
import {
  TransformationStorageAuditLogger,
  type SaveAuditEvent,
  type SaveRetryReason,
} from './transformation-storage-audit.logger';
import { Transformation } from './transformation.entity';
import {
  TransformationStorageErrorCode,
  TransformationStorageStatus,
} from './transformation.types';

/** The name of the interval in the `SchedulerRegistry`. */
export const TRANSFORMATION_SAVE_INTERVAL_NAME = 'transformation-save';

/** Waiting copies one run looks up in the database, saved or not. */
export const SAVE_SCAN_PAGE_SIZE = 1000;

/** Too old rows one run gives up on. No file is moved, so more than a batch. */
export const SAVE_EXPIRE_BATCH_SIZE = 100;

/**
 * A copy without a row is an orphan only after this time. `save=true` writes
 * the copy first and commits its row a moment later, so a young copy without
 * a visible row is normal. An hour is far longer than that insert can take.
 */
export const ORPHAN_COPY_MIN_AGE_MS = 60 * 60 * 1000;

/** What the worker needs from a `pending` row. */
export interface PendingSave {
  id: string;
  /** For the audit log only. */
  userId: string;
  key: string;
  /** Bytes of the result (`output_size`). */
  size: number;
}

/** A row that has one of the keys in the waiting folder. */
export interface CopyRow extends PendingSave {
  status: TransformationStorageStatus;
}

/** One page of the waiting folder, sorted by what to do with each copy. */
interface CopyPage {
  /** Its row is `pending`: save it. At most one batch. */
  waiting: PendingSave[];
  /** Its row is finished: only the delete of the copy is missing. */
  saved: string[];
  /** No row: an orphan, or its row is not committed yet. */
  withoutRow: string[];
}

/**
 * What one row ended with, for logs and tests. `retry`: still `pending`.
 * `skipped`: another process is saving it, its copy is gone, or it was no
 * longer `pending` (deleted, given up, or already saved).
 */
export type SaveOutcome = 'available' | 'retry' | 'error' | 'skipped';

/**
 * How one try ended inside its transaction. `not_tried`: nothing was written.
 * `unused`: written, but the row was no longer `pending` afterwards.
 */
type TryResult = 'available' | 'unused' | 'not_tried' | SaveRetryReason;

/** A new job, or the finished job of the same key put back in the queue. */
const REQUEUE_ON_CONFLICT = `ON CONFLICT (object_key) DO UPDATE
       SET status = '${StorageCleanupJobStatus.QUEUED}', attempts = 0,
           last_error_code = NULL, next_attempt_at = now(), updated_at = now()`;

/**
 * Moves saved results from the waiting folder to storage (theory 2.4,
 * "Background Saving").
 *
 * Every instance has its own waiting folder on its own disk and saves only
 * the copies it finds there. A `pending` row whose copy is not here belongs
 * to another instance and is not touched, except by step 3.
 *
 * One run:
 *
 * 1. Take the next page of the folder and look up the rows of its keys. Save
 *    up to one batch of `pending` ones, one at a time (see `save`).
 * 2. Delete the copies nobody needs: the row is already saved, or there is
 *    no row and the copy is older than `ORPHAN_COPY_MIN_AGE_MS`. A row goes
 *    away when its user or history is deleted, or in step 3, possibly on
 *    another instance, which can't reach this disk.
 * 3. Give up on rows still `pending` after
 *    `TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS` → `error`. Any instance does
 *    this for all rows, so a row whose instance or copy is lost gets an
 *    answer too.
 *
 * The next run continues in the folder where this one stopped and goes round
 * after the last key. So a full folder is handled page by page, and a file
 * that keeps failing waits for all the others before its next try.
 *
 * A crash at any point is safe: until the row is `available` the copy is
 * still there, and the next try writes the same key again, which replaces
 * the object. A result is recorded only if the row is still `pending`, so a
 * row that became `error` during a slow write never turns `available`.
 *
 * An object no row points at would stay in storage forever, so its key goes
 * to `storage_cleanup_jobs` (1.5), whose worker deletes it with retries.
 * This happens when the row was gone after the write, and when a row or an
 * orphan copy is given up: an earlier write may have succeeded without being
 * recorded.
 *
 * Every try writes one audit line (§1.5) with its own duration, except a
 * `skipped` one: whoever changed the row has already logged the outcome.
 * Giving up writes a line without a duration. If the database fails, the
 * line says `retry` and the run stops: the row is still `pending`.
 */
@Injectable()
export class TransformationSaveWorker implements OnModuleInit {
  private readonly logger = new Logger(TransformationSaveWorker.name);

  /** Stops a slow run from overlapping the next tick in this instance. */
  private running = false;

  /** The last key a run looked at; the next run starts after it. */
  private lastKey = '';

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

  /** One batch of saves, then the cleanup. The rest waits for the next tick. */
  async runOnce(): Promise<SaveOutcome[]> {
    const outcomes: SaveOutcome[] = [];
    const page = await this.nextPage();
    for (const row of page.waiting) {
      outcomes.push(await this.save(row));
    }
    await this.deleteLeftovers(page);
    // Last, so an old row whose copy is here gets one more try first.
    const expired = await this.expire();
    return [...outcomes, ...expired.map(() => 'error' as const)];
  }

  /**
   * The next copies after `lastKey`, going round to the first key at the
   * end. Stops at a full batch, so the copies after it are the next run's.
   */
  private async nextPage(): Promise<CopyPage> {
    const page: CopyPage = { waiting: [], saved: [], withoutRow: [] };
    const list = await this.pendingArea.listKeys();
    // `unavailable` is already logged; the other instances' rows still expire.
    if (list.status === 'unavailable' || list.keys.length === 0) {
      return page;
    }
    const all = [...list.keys].sort();
    const next = all.findIndex((key) => key > this.lastKey);
    const keys = (
      next === -1 ? all : [...all.slice(next), ...all.slice(0, next)]
    ).slice(0, SAVE_SCAN_PAGE_SIZE);

    const rows = await this.transformationsRepository.query<CopyRow[]>(
      `SELECT id, user_id AS "userId", stored_file_key AS "key",
              output_size AS "size", storage_status AS "status"
       FROM transformations
       WHERE stored_file_key = ANY($1::text[])`,
      [keys],
    );
    const rowOf = new Map(rows.map((row) => [row.key, row]));

    const batchSize = this.configService.get('TRANSFORMATION_SAVE_BATCH_SIZE');
    for (const key of keys) {
      if (page.waiting.length === batchSize) {
        break;
      }
      this.lastKey = key;
      const row = rowOf.get(key);
      if (!row) {
        page.withoutRow.push(key);
      } else if (row.status === TransformationStorageStatus.PENDING) {
        page.waiting.push(row);
      } else {
        page.saved.push(key);
      }
    }
    return page;
  }

  /**
   * One try to save one row:
   *
   * 1. Claim it, so two processes with the same folder don't both write it.
   * 2. Stream the copy to storage under the row's key.
   * 3. Set `available` and the retention deadline.
   * 4. After the commit, delete the copy.
   */
  private async save(row: PendingSave): Promise<SaveOutcome> {
    const startedAt = performance.now();
    const record = (outcome: Pick<SaveAuditEvent, 'result' | 'reason'>): void =>
      this.recordAudit(row, {
        ...outcome,
        durationMs: Math.round(performance.now() - startedAt),
      });

    let result: TryResult;
    try {
      result = await this.transformationsRepository.manager.transaction(
        (manager) => this.saveClaimed(manager, row),
      );
    } catch (error) {
      // `store()` never throws, so this is the database.
      record({ result: 'retry', reason: 'database_unavailable' });
      throw error;
    }

    switch (result) {
      case 'available':
        await this.deleteCopy(row);
        record({ result: 'success' });
        return 'available';
      case 'unused':
        await this.deleteCopy(row);
        return 'skipped';
      case 'not_tried':
        return 'skipped';
      default:
        record({ result: 'retry', reason: result });
        return 'retry';
    }
  }

  /**
   * The claim is an advisory lock (a lock on a number, not on a row), held
   * until the transaction ends. It needs no column, a crash releases it, and
   * unlike a row lock it does not make a user deletion wait for the upload.
   * The price: one database connection per instance is busy during an upload.
   *
   * The row is checked by a second statement, which sees everything the
   * previous owner of the lock has committed.
   */
  private async saveClaimed(
    manager: EntityManager,
    row: PendingSave,
  ): Promise<TryResult> {
    const [{ claimed }] = await manager.query<{ claimed: boolean }[]>(
      `SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS "claimed"`,
      [`transformation-save:${row.key}`],
    );
    if (!claimed || !(await this.isPending(manager, row))) {
      return 'not_tried';
    }

    const stored = await this.store(row);
    if (stored !== 'written') {
      return stored;
    }

    // TypeORM returns `[rows, affectedCount]` for a raw `UPDATE`.
    const [, updated] = await manager.query<[unknown[], number]>(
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
    );
    if (updated === 0) {
      await this.queueCleanupOfUnused(manager, [row.key]);
      return 'unused';
    }
    return 'available';
  }

  private async isPending(
    manager: EntityManager,
    row: PendingSave,
  ): Promise<boolean> {
    const rows = await manager.query<unknown[]>(
      `SELECT id FROM transformations
       WHERE id = $1 AND stored_file_key = $2 AND storage_status = 'pending'`,
      [row.id, row.key],
    );
    return rows.length > 0;
  }

  /**
   * Streams the copy to storage, so a large file is never in memory whole.
   * `written` only if storage took exactly `output_size` bytes. A throw (a
   * bug in an adapter) counts as "can't answer now", so it can't stop the
   * batch.
   */
  private async store(
    row: PendingSave,
  ): Promise<'written' | 'not_tried' | SaveRetryReason> {
    let copy: StorageReadResult;
    try {
      copy = await this.pendingArea.read(row.key);
    } catch {
      return 'copy_unreadable';
    }
    if (copy.status !== 'found') {
      // Gone since the folder was listed, usually because its row is being
      // deleted. If the row stays, it becomes `error` after the maximum age.
      return copy.status === 'not_found' ? 'not_tried' : 'copy_unreadable';
    }

    const { stream } = copy;
    try {
      if (copy.size !== row.size) {
        return 'copy_size_mismatch';
      }
      const { status } = await this.storage.write(row.key, {
        stream,
        size: row.size,
      });
      if (status === 'written') {
        return 'written';
      }
    } catch {
      // The same as `unavailable`.
    } finally {
      // Closes the file even if the adapter did not touch the stream.
      stream.destroy();
    }
    // Adapters destroy the stream without an error, so an error here is the
    // local disk's.
    return stream.errored ? 'copy_unreadable' : 'storage_unavailable';
  }

  /** Step 2 of a run. A failed delete is tried again when the page is back. */
  private async deleteLeftovers({
    saved,
    withoutRow,
  }: CopyPage): Promise<void> {
    const orphans: string[] = [];
    for (const key of withoutRow) {
      const ageMs = await this.pendingArea.ageMs(key);
      if (ageMs !== null && ageMs > ORPHAN_COPY_MIN_AGE_MS) {
        orphans.push(key);
      }
    }
    // The jobs first: without the copy nothing would remember the key.
    const unused =
      orphans.length > 0
        ? await this.queueCleanupOfUnused(
            this.transformationsRepository.manager,
            orphans,
          )
        : [];

    let deleted = 0;
    for (const key of [...saved, ...unused]) {
      const { status } = await this.pendingArea.delete(key);
      deleted += status === 'found' ? 1 : 0;
    }
    if (deleted > 0) {
      this.logger.log(
        `Transformation save leftovers deleted, count=${deleted}`,
      );
    }
  }

  /**
   * Step 3 of a run. One statement, because the update clears the key:
   * without the cleanup job nothing would remember the object any more.
   * The database clock, so all instances agree on the age. `SKIP LOCKED`:
   * two instances give up on different rows, and each row is logged once.
   */
  private async expire(): Promise<PendingSave[]> {
    const expired = await this.transformationsRepository.query<PendingSave[]>(
      `WITH old AS (
         SELECT id, user_id, stored_file_key, output_size
         FROM transformations
         WHERE storage_status = 'pending'
           AND completed_at < now() - make_interval(secs => $1::float8 / 1000)
         ORDER BY completed_at
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       ), failed AS (
         UPDATE transformations AS t
         SET storage_status = $3, stored_file_key = NULL,
             storage_error_code = $4
         FROM old
         WHERE t.id = old.id
         RETURNING old.*
       ), queued AS (
         INSERT INTO storage_cleanup_jobs (object_key, reason)
         SELECT stored_file_key, $5::storage_cleanup_job_reason FROM failed
         ${REQUEUE_ON_CONFLICT}
       )
       SELECT id, user_id AS "userId", stored_file_key AS "key",
              output_size AS "size"
       FROM failed`,
      [
        this.configService.get('TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS'),
        SAVE_EXPIRE_BATCH_SIZE,
        TransformationStorageStatus.ERROR,
        TransformationStorageErrorCode.SAVE_TIMED_OUT,
        StorageCleanupJobReason.ORPHAN_UPLOAD,
      ],
    );
    for (const row of expired) {
      this.recordAudit(row, {
        result: 'error',
        reason: TransformationStorageErrorCode.SAVE_TIMED_OUT,
      });
      // Another instance's copy is not here: that instance finds it without
      // a row and deletes it.
      await this.deleteCopy(row);
    }
    return expired;
  }

  /**
   * Queues the objects of these keys for deletion and returns the queued
   * keys. A key some row still has is left out: its object is in use.
   */
  private async queueCleanupOfUnused(
    manager: EntityManager,
    keys: string[],
  ): Promise<string[]> {
    // Rows, not `[rows, count]`: that is only for `UPDATE` and `DELETE`.
    const jobs = await manager.query<{ key: string }[]>(
      `INSERT INTO storage_cleanup_jobs (object_key, reason)
       SELECT unused.key, $2::storage_cleanup_job_reason
       FROM unnest($1::text[]) AS unused (key)
       WHERE NOT EXISTS (
         SELECT 1 FROM transformations WHERE stored_file_key = unused.key
       )
       ${REQUEUE_ON_CONFLICT}
       RETURNING object_key AS "key"`,
      [keys, StorageCleanupJobReason.ORPHAN_UPLOAD],
    );
    return jobs.map(({ key }) => key);
  }

  private recordAudit(
    row: PendingSave,
    outcome: Pick<SaveAuditEvent, 'result' | 'reason' | 'durationMs'>,
  ): void {
    this.audit.record({
      action: 'save',
      userId: row.userId,
      transformationId: row.id,
      size: row.size,
      ...outcome,
    });
  }

  /**
   * The result is already recorded, so a failure here is only logged. The
   * copy is then a leftover, which a later run deletes.
   */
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
