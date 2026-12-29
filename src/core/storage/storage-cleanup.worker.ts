import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { StorageCleanupJob } from './storage-cleanup-job.entity';
import {
  CLEANUP_BATCH_SIZE,
  CLEANUP_CLAIM_SECONDS,
  CLEANUP_ERROR_STORAGE_UNAVAILABLE,
  CLEANUP_MAX_ATTEMPTS,
  CLEANUP_POLL_INTERVAL_MS,
  CLEANUP_RETRY_DELAY_SECONDS,
  StorageCleanupJobStatus,
} from './storage-cleanup-job.types';
import { STORAGE_ADAPTER } from './storage.types';
import type { StorageAdapter } from './storage.types';

/** The columns the worker needs from a claimed job. */
export interface ClaimedCleanupJob {
  id: string;
  objectKey: string;
  attempts: number;
}

/**
 * What one job run ended with, for logs and tests. `deferred`: the job was
 * not tried in this run because storage was already down; it goes back to
 * the queue without counting an attempt.
 */
export type CleanupJobOutcome =
  | 'succeeded'
  | 'retry'
  | 'failed'
  | 'skipped'
  | 'deferred';

/**
 * Deletes the objects queued in `storage_cleanup_jobs` (1.5, "Partial
 * Storage and Mail Failures").
 *
 * The photo routes only insert a job in their transaction and answer right
 * away. This worker does the slow, failure-prone part later:
 *
 * 1. Claim up to `CLEANUP_BATCH_SIZE` `queued` jobs whose `next_attempt_at`
 *    has come. One `UPDATE ... FOR UPDATE SKIP LOCKED` statement: two
 *    instances never claim the same job, and no transaction stays open
 *    while storage is called. The claim lasts `CLEANUP_CLAIM_SECONDS`,
 *    longer than the slowest batch, so no job is run twice at once.
 * 2. Call `delete(key)` for each. `found` and `not_found` both mean "the
 *    object is gone", so the job is `succeeded`; that also makes a repeated
 *    run safe.
 * 3. On `unavailable`: `attempts + 1`, `last_error_code`, and a one-minute
 *    pause. The fifth failed attempt moves the job to `failed`. Storage
 *    is down, so the rest of the batch is not tried: those jobs go back to
 *    the queue for the same pause, with no attempt counted.
 *
 * The object key is never logged; the job id stands for it.
 */
@Injectable()
export class StorageCleanupWorker {
  private readonly logger = new Logger(StorageCleanupWorker.name);

  /** Stops a slow run from overlapping the next tick in this instance. */
  private running = false;

  constructor(
    @InjectRepository(StorageCleanupJob)
    private readonly jobsRepository: Repository<StorageCleanupJob>,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
  ) {}

  /**
   * The scheduler entry point. Never throws: an error here would only be
   * printed by the scheduler, and the next tick tries again anyway.
   */
  @Interval(CLEANUP_POLL_INTERVAL_MS)
  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await this.runOnce();
    } catch (error) {
      // Usually the database is down. The jobs stay `queued` and are picked
      // up when it is back. Only the error class: a driver message may
      // contain the SQL with an object key in it.
      this.logger.error(
        `Storage cleanup run failed, error=${error instanceof Error ? error.name : 'unknown'}`,
      );
    } finally {
      this.running = false;
    }
  }

  /**
   * One pass: claim the due jobs and process them one by one. After the
   * first `unavailable`, the rest are deferred instead of tried: each try
   * would wait for the storage timeout and fail anyway.
   */
  async runOnce(): Promise<CleanupJobOutcome[]> {
    const jobs = await this.claimDueJobs();
    const outcomes: CleanupJobOutcome[] = [];
    for (const [index, job] of jobs.entries()) {
      const outcome = await this.processJob(job);
      outcomes.push(outcome);
      if (outcome === 'retry' || outcome === 'failed') {
        const rest = jobs.slice(index + 1);
        await this.deferJobs(rest);
        outcomes.push(...rest.map((): CleanupJobOutcome => 'deferred'));
        break;
      }
    }
    return outcomes;
  }

  /**
   * Takes the due jobs and moves their `next_attempt_at` forward by
   * `CLEANUP_CLAIM_SECONDS`, so the claim is visible to the other instances
   * after this statement commits. Every result then sets its own
   * `next_attempt_at`. If this instance crashes before it reports a
   * result, the job simply becomes due again when the claim runs out.
   *
   * `SKIP LOCKED`: rows another instance is claiming right now are skipped,
   * not waited for. Database time (`now()`), not the app clock, so
   * instances with different clocks agree on what is due.
   */
  async claimDueJobs(): Promise<ClaimedCleanupJob[]> {
    // TypeORM returns `[rows, affectedCount]` for a raw `UPDATE`.
    const [rows] = await this.jobsRepository.query<
      [ClaimedCleanupJob[], number]
    >(
      `UPDATE storage_cleanup_jobs
       SET next_attempt_at = now() + make_interval(secs => $2),
           updated_at = now()
       WHERE id IN (
         SELECT id FROM storage_cleanup_jobs
         WHERE status = $1 AND next_attempt_at <= now()
         ORDER BY next_attempt_at
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, object_key AS "objectKey", attempts`,
      [
        StorageCleanupJobStatus.QUEUED,
        CLEANUP_CLAIM_SECONDS,
        CLEANUP_BATCH_SIZE,
      ],
    );
    return rows;
  }

  /** Deletes one object and records the result on its job. */
  async processJob(job: ClaimedCleanupJob): Promise<CleanupJobOutcome> {
    if (await this.objectIsGone(job.objectKey)) {
      return this.markSucceeded(job);
    }
    return this.recordFailure(job);
  }

  /**
   * Gives claimed but untried jobs back to the queue: due again after the
   * retry pause, `attempts` unchanged, because nothing was tried.
   */
  private async deferJobs(jobs: ClaimedCleanupJob[]): Promise<void> {
    if (jobs.length === 0) {
      return;
    }
    await this.jobsRepository.query(
      `UPDATE storage_cleanup_jobs
       SET next_attempt_at = now() + make_interval(secs => $3),
           updated_at = now()
       WHERE id = ANY($1::uuid[]) AND status = $2`,
      [
        jobs.map((job) => job.id),
        StorageCleanupJobStatus.QUEUED,
        CLEANUP_RETRY_DELAY_SECONDS,
      ],
    );
    this.logger.warn(
      `Storage cleanup deferred jobs, count=${jobs.length}, reason=${CLEANUP_ERROR_STORAGE_UNAVAILABLE}`,
    );
  }

  /**
   * `true` when storage confirms the object no longer exists. Adapters
   * return `unavailable` instead of throwing, but a bug in one must not
   * stop the whole batch, so a throw counts as `unavailable` too.
   */
  private async objectIsGone(key: string): Promise<boolean> {
    try {
      const result = await this.storage.delete(key);
      return result.status !== 'unavailable';
    } catch {
      return false;
    }
  }

  /**
   * Only a `queued` job is updated: if a late duplicate run of the same job
   * comes after the job already finished, it changes nothing.
   */
  private async markSucceeded(
    job: ClaimedCleanupJob,
  ): Promise<CleanupJobOutcome> {
    const result = await this.jobsRepository.update(
      { id: job.id, status: StorageCleanupJobStatus.QUEUED },
      { status: StorageCleanupJobStatus.SUCCEEDED, lastErrorCode: null },
    );
    if (!result.affected) {
      return 'skipped';
    }
    this.logger.log(`Storage cleanup job succeeded, jobId=${job.id}`);
    return 'succeeded';
  }

  /**
   * Counts the attempt in SQL (`attempts + 1`), not from the claimed copy,
   * so two runs of the same job can't both write the same number. The
   * fifth failure moves the job to `failed` in the same statement.
   */
  private async recordFailure(
    job: ClaimedCleanupJob,
  ): Promise<CleanupJobOutcome> {
    const [rows] = await this.jobsRepository.query<
      [{ attempts: number; status: StorageCleanupJobStatus }[], number]
    >(
      `UPDATE storage_cleanup_jobs
       SET attempts = attempts + 1,
           status = CASE WHEN attempts + 1 >= $3
                         THEN $4::storage_cleanup_job_status
                         ELSE status END,
           last_error_code = $5,
           next_attempt_at = now() + make_interval(secs => $6),
           updated_at = now()
       WHERE id = $1 AND status = $2
       RETURNING attempts, status`,
      [
        job.id,
        StorageCleanupJobStatus.QUEUED,
        CLEANUP_MAX_ATTEMPTS,
        StorageCleanupJobStatus.FAILED,
        CLEANUP_ERROR_STORAGE_UNAVAILABLE,
        CLEANUP_RETRY_DELAY_SECONDS,
      ],
    );

    const row = rows[0];
    if (!row) {
      return 'skipped';
    }

    if (row.status === StorageCleanupJobStatus.FAILED) {
      this.logger.error(
        `Storage cleanup job failed, jobId=${job.id}, attempts=${row.attempts}, error=${CLEANUP_ERROR_STORAGE_UNAVAILABLE}`,
      );
      return 'failed';
    }
    this.logger.warn(
      `Storage cleanup job will retry, jobId=${job.id}, attempts=${row.attempts}, error=${CLEANUP_ERROR_STORAGE_UNAVAILABLE}`,
    );
    return 'retry';
  }
}
