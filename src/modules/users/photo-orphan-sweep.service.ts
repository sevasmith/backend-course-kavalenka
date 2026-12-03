import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { StorageCleanupJob } from '@/core/storage/storage-cleanup-job.entity';
import { StorageCleanupJobReason } from '@/core/storage/storage-cleanup-job.types';
import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import type { StorageAdapter } from '@/core/storage/storage.types';
import { PHOTO_KEY_PREFIX } from './photo-pipeline.types';

/**
 * Only objects older than this are orphans (1.5: "older than one hour").
 * A younger object may belong to an upload whose transaction has not
 * committed yet, and deleting it would break that profile.
 */
export const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;

/** How often each instance runs the sweep. */
export const ORPHAN_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

/** Keys checked per SQL statement, so one statement stays small. */
export const ORPHAN_SWEEP_CHUNK_SIZE = 500;

/** What one sweep found, for logs and tests. */
export interface OrphanSweepResult {
  /** Objects under `avatars/` older than one hour. */
  checked: number;
  /** New `orphan_upload` cleanup jobs. */
  queued: number;
}

/**
 * The periodic reconciliation for photo objects (1.5, "Partial Storage and
 * Mail Failures").
 *
 * An upload writes the object first and points `users.photo_key` at it
 * afterwards. If that transaction rolls back and the immediate delete also
 * fails, or the process dies in between, the object has no owner. Nothing
 * in the database knows its key, so only storage can tell about it.
 *
 * Each run:
 * 1. Lists the objects under `avatars/` and keeps those older than one
 *    hour.
 * 2. For each such key that no `users.photo_key` points to, inserts an
 *    `orphan_upload` cleanup job. The cleanup worker deletes the object
 *    and retries like for any other job.
 *
 * It never deletes anything itself, so there is one place that deletes
 * objects and one retry policy. `ON CONFLICT DO NOTHING` on the unique
 * `object_key` makes a repeated run, or two instances running at once,
 * harmless: a key already queued (for any reason) is skipped.
 */
@Injectable()
export class PhotoOrphanSweepService {
  private readonly logger = new Logger(PhotoOrphanSweepService.name);

  /** Stops a slow run from overlapping the next tick in this instance. */
  private running = false;

  constructor(
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    @InjectRepository(StorageCleanupJob)
    private readonly cleanupJobsRepository: Repository<StorageCleanupJob>,
  ) {}

  /** The scheduler entry point. Never throws; the next tick tries again. */
  @Interval(ORPHAN_SWEEP_INTERVAL_MS)
  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await this.sweep();
    } catch (error) {
      // Only the error class: a driver message may contain the SQL with
      // object keys in it.
      this.logger.error(
        `Orphan photo sweep failed, error=${error instanceof Error ? error.name : 'unknown'}`,
      );
    } finally {
      this.running = false;
    }
  }

  /**
   * One run. `now` is a parameter only so tests can fix the time. Returns
   * `null` when storage could not list the objects: "unavailable" must
   * never be read as "no objects".
   */
  async sweep(now = new Date()): Promise<OrphanSweepResult | null> {
    const listed = await this.storage.list(PHOTO_KEY_PREFIX);
    if (listed.status === 'unavailable') {
      this.logger.warn(
        'Orphan photo sweep skipped, reason=storage_unavailable',
      );
      return null;
    }

    const cutoff = now.getTime() - ORPHAN_MIN_AGE_MS;
    const oldKeys = listed.objects
      .filter((object) => object.lastModified.getTime() < cutoff)
      .map((object) => object.key);

    let queued = 0;
    for (let i = 0; i < oldKeys.length; i += ORPHAN_SWEEP_CHUNK_SIZE) {
      const jobIds = await this.queueUnusedKeys(
        oldKeys.slice(i, i + ORPHAN_SWEEP_CHUNK_SIZE),
      );
      // One line per new job (1.5 §1.5: cleanup creation), in the same
      // format as the worker's retry and completion lines, so a job can be
      // followed from creation to deletion by its id. Never the key.
      for (const jobId of jobIds) {
        this.logger.log(
          `Storage cleanup job created, jobId=${jobId}, reason=${StorageCleanupJobReason.ORPHAN_UPLOAD}`,
        );
      }
      queued += jobIds.length;
    }

    // Counts only: never the keys.
    this.logger.log(
      `Orphan photo sweep done, checked=${oldKeys.length}, queued=${queued}`,
    );
    return { checked: oldKeys.length, queued };
  }

  /**
   * One statement: the "no profile uses it" check and the insert happen
   * together, with no gap for the application in between. The unique index
   * on `users.photo_key` makes the `NOT EXISTS` check an index lookup.
   *
   * Returns the ids of the jobs it created (a key already queued is skipped
   * by `ON CONFLICT` and returns no row).
   */
  private async queueUnusedKeys(keys: string[]): Promise<string[]> {
    const rows = await this.cleanupJobsRepository.query<{ id: string }[]>(
      `INSERT INTO storage_cleanup_jobs (object_key, reason)
       SELECT k.key, $2
       FROM unnest($1::text[]) AS k(key)
       WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.photo_key = k.key)
       ON CONFLICT (object_key) DO NOTHING
       RETURNING id`,
      [keys, StorageCleanupJobReason.ORPHAN_UPLOAD],
    );
    return rows.map((row) => row.id);
  }
}
