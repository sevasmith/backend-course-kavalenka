import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { UserDataEraserRegistry } from '@/core/erasure/user-data-eraser.registry';
import type {
  ErasureFailureCode,
  ErasureResult,
  UserDataEraser,
} from '@/core/erasure/user-data-eraser.types';
import { DeletionAuditLogger } from './deletion-audit';
import {
  DeletionFinalizationError,
  DeletionFinalizationService,
} from './deletion-finalization.service';
import { DeletionJob } from './deletion-job.entity';
import {
  DELETION_MAX_RUNS,
  DELETION_POLL_INTERVAL_MS,
  DELETION_RETRY_DELAY_SECONDS,
  DeletionJobStatus,
  DeletionWorkerErrorCode,
} from './deletion-job.types';
import type { ClaimedDeletionJob } from './deletion-job.types';

/** A safe code the worker may write to `last_error_code`. */
type DeletionErrorCode = ErasureFailureCode | DeletionWorkerErrorCode;

/**
 * What one run ended with, for logs and tests.
 *
 * - `idle`: no job was due.
 * - `succeeded`: all erasers and the finalization succeeded.
 * - `retry`: a retryable failure; the job is `queued` again after a pause.
 * - `failed`: a permanent failure or the last run; the job is `failed`.
 * - `skipped`: the lease of this run was taken over, so its result was
 *   dropped (the job belongs to another worker now).
 */
export type DeletionJobOutcome =
  | 'idle'
  | 'succeeded'
  | 'retry'
  | 'failed'
  | 'skipped';

/**
 * Runs accepted user deletions in the background (1.6, "Asynchronous
 * Cleanup").
 *
 * 1. Claim one due job in a single `UPDATE ... FOR UPDATE SKIP LOCKED`:
 *    a `queued` job whose `next_attempt_at` has come, or a `running` job
 *    whose lease expired (its worker crashed). The job becomes `running`
 *    with `lease_until = now() + DELETION_WORKER_LEASE_SECONDS` and
 *    `attempts + 1`. While the lease is alive, no other worker takes it.
 * 2. Call every registered eraser in turn, with no transaction open. They
 *    are idempotent, so a repeated run after a crash is safe.
 * 3. All succeeded → the final anonymization transaction
 *    (`DeletionFinalizationService`). A retryable failure
 *    → back to `queued` with a one-minute pause; a permanent failure or the
 *    fifth run → `failed`. The user stays `deleting` in both cases.
 *
 * Every step goes to `DeletionAuditLogger` (claim, success, retry, failure,
 * a dropped result) with a safe code only: no job id, user id or key.
 */
@Injectable()
export class DeletionWorker {
  private readonly logger = new Logger(DeletionWorker.name);

  /** Stops a slow run from overlapping the next tick in this instance. */
  private running = false;

  constructor(
    @InjectRepository(DeletionJob)
    private readonly jobsRepository: Repository<DeletionJob>,
    private readonly registry: UserDataEraserRegistry,
    private readonly finalization: DeletionFinalizationService,
    private readonly configService: ConfigService,
    private readonly audit: DeletionAuditLogger,
  ) {}

  /**
   * The scheduler entry point. Never throws: the scheduler would only print
   * the error, and the next tick tries again anyway.
   */
  @Interval(DELETION_POLL_INTERVAL_MS)
  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await this.runOnce();
    } catch (error) {
      // Usually the database is down; the job stays as it is and is picked
      // up later. Only the error class: a driver message may contain SQL.
      this.logger.error(
        `Deletion worker run failed, error=${error instanceof Error ? error.name : 'unknown'}`,
      );
    } finally {
      this.running = false;
    }
  }

  /** One pass: claim at most one due job and run it. */
  async runOnce(): Promise<DeletionJobOutcome> {
    const job = await this.claimJob();
    if (!job) {
      return 'idle';
    }
    this.audit.record('job_claimed');
    return this.processJob(job);
  }

  /**
   * Takes one due job and makes it `running` under a lease.
   *
   * `SKIP LOCKED`: a row another instance is claiming right now is skipped,
   * not waited for. Database time (`now()`), not the app clock, so all
   * instances agree on what is due and when a lease ends.
   * `next_attempt_at` is cleared: it only has a meaning in `queued`.
   */
  async claimJob(): Promise<ClaimedDeletionJob | null> {
    const leaseSeconds = this.configService.get(
      'DELETION_WORKER_LEASE_SECONDS',
    );
    // TypeORM returns `[rows, affectedCount]` for a raw `UPDATE`.
    const [rows] = await this.jobsRepository.query<
      [ClaimedDeletionJob[], number]
    >(
      `UPDATE deletion_jobs
       SET status = $2::deletion_job_status,
           lease_until = now() + make_interval(secs => $3),
           next_attempt_at = NULL,
           attempts = attempts + 1,
           updated_at = now()
       WHERE id = (
         SELECT id FROM deletion_jobs
         WHERE (status = $1::deletion_job_status AND next_attempt_at <= now())
            OR (status = $2::deletion_job_status AND lease_until < now())
         ORDER BY COALESCE(next_attempt_at, lease_until)
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, user_id AS "userId", attempts`,
      [DeletionJobStatus.QUEUED, DeletionJobStatus.RUNNING, leaseSeconds],
    );
    return rows[0] ?? null;
  }

  /** Runs the erasers and the finalization for a claimed job. */
  async processJob(job: ClaimedDeletionJob): Promise<DeletionJobOutcome> {
    // The previous run was the last allowed one and never reported back
    // (a crash during it): count it as a failed run, try nothing more.
    if (job.attempts > DELETION_MAX_RUNS) {
      return this.recordFailure(
        job,
        'permanent_failure',
        DeletionWorkerErrorCode.LEASE_EXPIRED,
      );
    }

    for (const eraser of this.registry.list()) {
      const result = await this.erase(eraser, job);
      if (result.outcome !== 'succeeded') {
        return this.recordFailure(job, result.outcome, result.code);
      }
    }

    try {
      await this.finalization.finalize(job);
    } catch (error) {
      // A known refusal carries its own outcome and code; anything else
      // (usually the database) is a retryable `finalization_failed`.
      if (error instanceof DeletionFinalizationError) {
        return this.recordFailure(job, error.outcome, error.code);
      }
      return this.recordFailure(
        job,
        'retryable_failure',
        DeletionWorkerErrorCode.FINALIZATION_FAILED,
      );
    }
    this.audit.record('job_succeeded');
    return 'succeeded';
  }

  /**
   * Erasers return a result instead of throwing, but a bug in one must not
   * stop the worker or put an error text with a key into the logs.
   */
  private async erase(
    eraser: UserDataEraser,
    job: ClaimedDeletionJob,
  ): Promise<
    | ErasureResult
    | {
        outcome: 'retryable_failure';
        code: DeletionWorkerErrorCode;
      }
  > {
    try {
      return await eraser.eraseUserData(job.userId, job.id);
    } catch {
      return {
        outcome: 'retryable_failure',
        code: DeletionWorkerErrorCode.ERASER_THREW,
      };
    }
  }

  /**
   * Ends a failed run. A retryable failure with runs left → `queued` after
   * the pause; otherwise → `failed` (`finished_at` stays null: it marks
   * success only). The lease is released either way.
   *
   * The `WHERE` on `running` + `attempts` is the fence: if this run lost
   * its lease and another worker claimed the job, `attempts` has moved on
   * and nothing is written.
   */
  private async recordFailure(
    job: ClaimedDeletionJob,
    outcome: 'retryable_failure' | 'permanent_failure',
    code: DeletionErrorCode,
  ): Promise<DeletionJobOutcome> {
    const retry =
      outcome === 'retryable_failure' && job.attempts < DELETION_MAX_RUNS;

    const result = await this.jobsRepository.update(
      { id: job.id, status: DeletionJobStatus.RUNNING, attempts: job.attempts },
      {
        status: retry ? DeletionJobStatus.QUEUED : DeletionJobStatus.FAILED,
        leaseUntil: null,
        nextAttemptAt: retry
          ? () => `now() + interval '${DELETION_RETRY_DELAY_SECONDS} seconds'`
          : null,
        lastErrorCode: code,
      },
    );
    if (!result.affected) {
      this.audit.record('job_result_dropped', { code: 'lease_lost' });
      return 'skipped';
    }

    if (retry) {
      this.audit.record('job_retry', { code });
      return 'retry';
    }
    this.audit.record('job_failed', { code });
    return 'failed';
  }
}
