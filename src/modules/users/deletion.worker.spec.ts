import type { Repository } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';
import { UserDataEraserRegistry } from '@/core/erasure/user-data-eraser.registry';
import {
  ErasureFailureCode,
  type ErasureResult,
} from '@/core/erasure/user-data-eraser.types';
import {
  DeletionFinalizationError,
  type DeletionFinalizationService,
} from './deletion-finalization.service';
import type { DeletionJob } from './deletion-job.entity';
import {
  type ClaimedDeletionJob,
  DELETION_MAX_RUNS,
  DELETION_RETRY_DELAY_SECONDS,
  DeletionJobStatus,
  DeletionWorkerErrorCode,
} from './deletion-job.types';
import type { DeletionAuditLogger } from './deletion-audit';
import { DeletionWorker } from './deletion.worker';

/**
 * The SQL itself (SKIP LOCKED, the lease, `attempts + 1`) runs against a
 * real database in the e2e tests. Here: which eraser result leads to which
 * job update, the fence, and that errors never escape the scheduler tick.
 */
describe('DeletionWorker', () => {
  const job: ClaimedDeletionJob = {
    id: '0123456789abcdef0123456789abcdef',
    userId: '6d1f0c2a-3b4e-4f5a-8b9c-0d1e2f3a4b5c',
    attempts: 1,
  };

  let query: jest.Mock;
  let update: jest.Mock;
  let finalize: jest.Mock;
  let registry: UserDataEraserRegistry;
  let worker: DeletionWorker;
  let record: jest.Mock;

  const addEraser = (
    name: string,
    impl: () => Promise<ErasureResult>,
  ): jest.Mock => {
    const eraseUserData = jest.fn(impl);
    registry.register({ name, eraseUserData });
    return eraseUserData;
  };

  /** The `set` part of the only `update` call. */
  const updatedFields = (): Record<string, unknown> =>
    (update.mock.calls[0] as [unknown, Record<string, unknown>])[1];

  beforeEach(() => {
    query = jest.fn();
    update = jest.fn().mockResolvedValue({ affected: 1 });
    finalize = jest.fn().mockResolvedValue(undefined);
    registry = new UserDataEraserRegistry();
    record = jest.fn();
    worker = new DeletionWorker(
      { query, update } as unknown as Repository<DeletionJob>,
      registry,
      { finalize } as unknown as DeletionFinalizationService,
      { get: jest.fn().mockReturnValue(300) } as unknown as ConfigService,
      { record } as unknown as DeletionAuditLogger,
    );
  });

  it('uses the limits of the theory: 5 runs, a 1-minute pause', () => {
    expect(DELETION_MAX_RUNS).toBe(5);
    expect(DELETION_RETRY_DELAY_SECONDS).toBe(60);
  });

  describe('claimJob', () => {
    /** The SQL with every run of whitespace as one space, so the checks
     * below do not depend on how the query is wrapped. */
    const oneLine = (sql: string) => sql.replace(/\s+/g, ' ');

    it('claims a due queued or lease-expired running job with SKIP LOCKED', async () => {
      query.mockResolvedValue([[job], 1]);

      await expect(worker.claimJob()).resolves.toEqual(job);

      const [rawSql, params] = query.mock.calls[0] as [string, unknown[]];
      const sql = oneLine(rawSql);
      expect(sql).toContain('FOR UPDATE SKIP LOCKED');
      expect(sql).toContain('next_attempt_at <= now()');
      expect(sql).toContain('lease_until < now()');
      expect(sql).toContain('attempts = attempts + 1');
      expect(params).toEqual([
        DeletionJobStatus.QUEUED,
        DeletionJobStatus.RUNNING,
        300,
      ]);
    });

    it('makes the job running with a lease from DELETION_WORKER_LEASE_SECONDS and attempts + 1', async () => {
      const get = jest.fn().mockReturnValue(300);
      worker = new DeletionWorker(
        { query, update } as unknown as Repository<DeletionJob>,
        registry,
        { finalize } as unknown as DeletionFinalizationService,
        { get } as unknown as ConfigService,
        { record } as unknown as DeletionAuditLogger,
      );
      query.mockResolvedValue([[job], 1]);

      await worker.claimJob();

      expect(get).toHaveBeenCalledWith('DELETION_WORKER_LEASE_SECONDS');
      const [rawSql, params] = query.mock.calls[0] as [string, unknown[]];
      const sql = oneLine(rawSql);
      const [setPart] = sql.split('WHERE');
      expect(setPart).toContain('status = $2::deletion_job_status');
      expect(setPart).toContain(
        'lease_until = now() + make_interval(secs => $3)',
      );
      expect(setPart).toContain('attempts = attempts + 1');
      expect(setPart).toContain('next_attempt_at = NULL');
      expect(params[1]).toBe(DeletionJobStatus.RUNNING);
      expect(params[2]).toBe(300);
    });

    it('claims a running job only when its lease has expired, one job at a time', async () => {
      query.mockResolvedValue([[], 0]);

      await worker.claimJob();

      const sql = oneLine((query.mock.calls[0] as [string])[0]);
      const where = sql.slice(sql.indexOf('SELECT id FROM deletion_jobs'));
      // The only branch for `running` ($2) requires an expired lease, so a
      // job with a live lease is never picked.
      expect(where.match(/\$2::deletion_job_status/g)).toHaveLength(1);
      expect(where).toMatch(
        /status = \$2::deletion_job_status AND lease_until < now\(\)/,
      );
      // `queued` ($1) only once its pause is over.
      expect(where).toMatch(
        /status = \$1::deletion_job_status AND next_attempt_at <= now\(\)/,
      );
      expect(where).toContain('LIMIT 1');
    });

    it('audits job_claimed when runOnce claims a job', async () => {
      query.mockResolvedValue([[job], 1]);

      await expect(worker.runOnce()).resolves.toBe('succeeded');

      expect(record.mock.calls).toEqual([['job_claimed'], ['job_succeeded']]);
      // No job id, user id or other detail reaches the audit.
      expect(JSON.stringify(record.mock.calls)).not.toContain(job.id);
      expect(JSON.stringify(record.mock.calls)).not.toContain(job.userId);
    });

    it('returns null when no job is due', async () => {
      query.mockResolvedValue([[], 0]);

      await expect(worker.claimJob()).resolves.toBeNull();
      await expect(worker.runOnce()).resolves.toBe('idle');
    });
  });

  describe('processJob', () => {
    it('calls every eraser in turn, then the finalization', async () => {
      const calls: string[] = [];
      addEraser('a', () => {
        calls.push('a');
        return Promise.resolve({ outcome: 'succeeded' });
      });
      addEraser('b', () => {
        calls.push('b');
        return Promise.resolve({ outcome: 'succeeded' });
      });
      finalize.mockImplementation(() => {
        calls.push('finalize');
        return Promise.resolve();
      });

      await expect(worker.processJob(job)).resolves.toBe('succeeded');

      expect(calls).toEqual(['a', 'b', 'finalize']);
      expect(finalize).toHaveBeenCalledWith(job);
      expect(update).not.toHaveBeenCalled();
      expect(record).toHaveBeenCalledWith('job_succeeded');
    });

    it('passes the user id and the job id to the eraser', async () => {
      const erase = addEraser('a', () =>
        Promise.resolve({ outcome: 'succeeded' }),
      );

      await worker.processJob(job);

      expect(erase).toHaveBeenCalledWith(job.userId, job.id);
    });

    it('queues a retryable failure again after the pause, fenced by attempts', async () => {
      addEraser('a', () =>
        Promise.resolve({
          outcome: 'retryable_failure',
          code: ErasureFailureCode.STORAGE_UNAVAILABLE,
        }),
      );
      const later = addEraser('b', () =>
        Promise.resolve({ outcome: 'succeeded' }),
      );

      await expect(worker.processJob(job)).resolves.toBe('retry');

      expect(later).not.toHaveBeenCalled();
      expect(finalize).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith(
        { id: job.id, status: DeletionJobStatus.RUNNING, attempts: 1 },
        expect.objectContaining({
          status: DeletionJobStatus.QUEUED,
          leaseUntil: null,
          lastErrorCode: ErasureFailureCode.STORAGE_UNAVAILABLE,
        }),
      );
      const nextAttemptAt = updatedFields().nextAttemptAt as () => string;
      expect(nextAttemptAt()).toContain(`${DELETION_RETRY_DELAY_SECONDS}`);
      expect(record).toHaveBeenCalledWith('job_retry', {
        code: ErasureFailureCode.STORAGE_UNAVAILABLE,
      });
    });

    it('still retries a retryable failure on the fourth run', async () => {
      addEraser('a', () =>
        Promise.resolve({
          outcome: 'retryable_failure',
          code: ErasureFailureCode.STORAGE_UNAVAILABLE,
        }),
      );

      await expect(
        worker.processJob({ ...job, attempts: DELETION_MAX_RUNS - 1 }),
      ).resolves.toBe('retry');

      expect(updatedFields()).toMatchObject({
        status: DeletionJobStatus.QUEUED,
      });
    });

    it('fails the job after a retryable failure on the fifth run', async () => {
      addEraser('a', () =>
        Promise.resolve({
          outcome: 'retryable_failure',
          code: ErasureFailureCode.STORAGE_UNAVAILABLE,
        }),
      );

      await expect(
        worker.processJob({ ...job, attempts: DELETION_MAX_RUNS }),
      ).resolves.toBe('failed');

      expect(updatedFields()).toEqual({
        status: DeletionJobStatus.FAILED,
        leaseUntil: null,
        nextAttemptAt: null,
        lastErrorCode: ErasureFailureCode.STORAGE_UNAVAILABLE,
      });
      expect(record).toHaveBeenCalledWith('job_failed', {
        code: ErasureFailureCode.STORAGE_UNAVAILABLE,
      });
    });

    it('fails the job at once on a permanent failure', async () => {
      addEraser('a', () =>
        Promise.resolve({
          outcome: 'permanent_failure',
          code: ErasureFailureCode.DATABASE_UNAVAILABLE,
        }),
      );

      await expect(worker.processJob(job)).resolves.toBe('failed');

      expect(updatedFields()).toMatchObject({
        status: DeletionJobStatus.FAILED,
        lastErrorCode: ErasureFailureCode.DATABASE_UNAVAILABLE,
      });
    });

    it('a permanent failure stops the run: no later eraser, no finalization, user left deleting', async () => {
      addEraser('a', () =>
        Promise.resolve({
          outcome: 'permanent_failure',
          code: ErasureFailureCode.STORAGE_UNAVAILABLE,
        }),
      );
      const later = addEraser('b', () =>
        Promise.resolve({ outcome: 'succeeded' }),
      );

      await expect(worker.processJob(job)).resolves.toBe('failed');

      expect(later).not.toHaveBeenCalled();
      // The finalization is the only place that changes the user, so the
      // user stays `deleting`.
      expect(finalize).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith(
        {
          id: job.id,
          status: DeletionJobStatus.RUNNING,
          attempts: job.attempts,
        },
        {
          status: DeletionJobStatus.FAILED,
          leaseUntil: null,
          nextAttemptAt: null,
          lastErrorCode: ErasureFailureCode.STORAGE_UNAVAILABLE,
        },
      );
      expect(record).toHaveBeenCalledWith('job_failed', {
        code: ErasureFailureCode.STORAGE_UNAVAILABLE,
      });
    });

    it('treats a throwing eraser as a retryable failure', async () => {
      addEraser('a', () => Promise.reject(new Error('secret key in message')));

      await expect(worker.processJob(job)).resolves.toBe('retry');

      expect(updatedFields()).toMatchObject({
        status: DeletionJobStatus.QUEUED,
        lastErrorCode: DeletionWorkerErrorCode.ERASER_THREW,
      });
    });

    it('a throwing eraser never leaks its message and fails the job on the fifth run', async () => {
      addEraser('a', () => Promise.reject(new Error('secret key in message')));

      await expect(
        worker.processJob({ ...job, attempts: DELETION_MAX_RUNS }),
      ).resolves.toBe('failed');

      expect(finalize).not.toHaveBeenCalled();
      expect(updatedFields()).toMatchObject({
        status: DeletionJobStatus.FAILED,
        lastErrorCode: DeletionWorkerErrorCode.ERASER_THREW,
      });
      expect(
        JSON.stringify([update.mock.calls, record.mock.calls]),
      ).not.toContain('secret key');
    });

    it('retries when the finalization throws', async () => {
      finalize.mockRejectedValue(new Error('db down'));

      await expect(worker.processJob(job)).resolves.toBe('retry');

      expect(updatedFields()).toMatchObject({
        status: DeletionJobStatus.QUEUED,
        lastErrorCode: DeletionWorkerErrorCode.FINALIZATION_FAILED,
      });
    });

    it('records the outcome and code of a known finalization refusal', async () => {
      finalize.mockRejectedValue(
        new DeletionFinalizationError(
          'retryable_failure',
          DeletionWorkerErrorCode.CONSISTENCY_VIOLATION,
        ),
      );

      await expect(worker.processJob(job)).resolves.toBe('retry');

      expect(updatedFields()).toMatchObject({
        status: DeletionJobStatus.QUEUED,
        lastErrorCode: DeletionWorkerErrorCode.CONSISTENCY_VIOLATION,
      });
    });

    it('fails the job on a permanent finalization refusal', async () => {
      finalize.mockRejectedValue(
        new DeletionFinalizationError(
          'permanent_failure',
          DeletionWorkerErrorCode.CONSISTENCY_VIOLATION,
        ),
      );

      await expect(worker.processJob(job)).resolves.toBe('failed');

      expect(updatedFields()).toMatchObject({
        status: DeletionJobStatus.FAILED,
        lastErrorCode: DeletionWorkerErrorCode.CONSISTENCY_VIOLATION,
      });
    });

    it('fails a job whose last run never reported back, without erasing', async () => {
      const erase = addEraser('a', () =>
        Promise.resolve({ outcome: 'succeeded' }),
      );

      await expect(
        worker.processJob({ ...job, attempts: DELETION_MAX_RUNS + 1 }),
      ).resolves.toBe('failed');

      expect(erase).not.toHaveBeenCalled();
      expect(updatedFields()).toMatchObject({
        status: DeletionJobStatus.FAILED,
        lastErrorCode: DeletionWorkerErrorCode.LEASE_EXPIRED,
      });
    });

    it('drops the result when the lease was taken over', async () => {
      update.mockResolvedValue({ affected: 0 });
      addEraser('a', () =>
        Promise.resolve({
          outcome: 'retryable_failure',
          code: ErasureFailureCode.STORAGE_UNAVAILABLE,
        }),
      );

      await expect(worker.processJob(job)).resolves.toBe('skipped');
      expect(record).toHaveBeenCalledWith('job_result_dropped', {
        code: 'lease_lost',
      });
    });
  });

  describe('tick', () => {
    it('never throws when the database is down', async () => {
      query.mockRejectedValue(new Error('connection refused'));

      await expect(worker.tick()).resolves.toBeUndefined();
    });

    it('does not start a second run while one is still going', async () => {
      let release!: (value: [ClaimedDeletionJob[], number]) => void;
      query.mockReturnValue(
        new Promise((resolve) => {
          release = resolve;
        }),
      );

      const first = worker.tick();
      await worker.tick();
      expect(query).toHaveBeenCalledTimes(1);

      release([[], 0]);
      await first;
      query.mockResolvedValue([[], 0]);
      await worker.tick();
      expect(query).toHaveBeenCalledTimes(2);
    });
  });
});
