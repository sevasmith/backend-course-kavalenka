import type { Repository } from 'typeorm';

import type { StorageCleanupJob } from './storage-cleanup-job.entity';
import {
  CLEANUP_BATCH_SIZE,
  CLEANUP_CLAIM_SECONDS,
  CLEANUP_ERROR_STORAGE_UNAVAILABLE,
  CLEANUP_MAX_ATTEMPTS,
  CLEANUP_RETRY_DELAY_SECONDS,
  StorageCleanupJobStatus,
} from './storage-cleanup-job.types';
import {
  ClaimedCleanupJob,
  StorageCleanupWorker,
} from './storage-cleanup.worker';
import type { StorageAdapter } from './storage.types';

/**
 * The SQL itself (SKIP LOCKED, `attempts + 1`, the CASE) runs against a
 * real database in the e2e tests. Here: which result leads to which
 * update, and that errors never escape the scheduler tick.
 */
describe('StorageCleanupWorker', () => {
  const job: ClaimedCleanupJob = {
    id: '6d1f0c2a-3b4e-4f5a-8b9c-0d1e2f3a4b5c',
    objectKey: 'avatars/0123456789abcdef0123456789abcdef.webp',
    attempts: 0,
  };

  let query: jest.Mock;
  let update: jest.Mock;
  let remove: jest.Mock;
  let worker: StorageCleanupWorker;

  beforeEach(() => {
    query = jest.fn();
    update = jest.fn().mockResolvedValue({ affected: 1 });
    remove = jest.fn().mockResolvedValue({ status: 'found' });
    worker = new StorageCleanupWorker(
      { query, update } as unknown as Repository<StorageCleanupJob>,
      { delete: remove } as unknown as StorageAdapter,
    );
  });

  it('uses the limits of the theory: 5 attempts, a 1-minute pause', () => {
    expect(CLEANUP_MAX_ATTEMPTS).toBe(5);
    expect(CLEANUP_RETRY_DELAY_SECONDS).toBe(60);
    // A claim must outlive the slowest batch, or two instances share a job.
    expect(CLEANUP_CLAIM_SECONDS).toBeGreaterThan(CLEANUP_RETRY_DELAY_SECONDS);
  });

  describe('claimDueJobs', () => {
    it('claims queued, due jobs with SKIP LOCKED and returns the rows', async () => {
      query.mockResolvedValue([[job], 1]);

      await expect(worker.claimDueJobs()).resolves.toEqual([job]);

      const [sql, params] = query.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain('FOR UPDATE SKIP LOCKED');
      expect(sql).toContain('next_attempt_at <= now()');
      expect(params).toEqual([
        StorageCleanupJobStatus.QUEUED,
        CLEANUP_CLAIM_SECONDS,
        CLEANUP_BATCH_SIZE,
      ]);
    });
  });

  describe('processJob', () => {
    it.each(['found', 'not_found'])(
      'marks the job succeeded when delete answers %s',
      async (status) => {
        remove.mockResolvedValue({ status });

        await expect(worker.processJob(job)).resolves.toBe('succeeded');

        expect(remove).toHaveBeenCalledWith(job.objectKey);
        expect(update).toHaveBeenCalledWith(
          { id: job.id, status: StorageCleanupJobStatus.QUEUED },
          { status: StorageCleanupJobStatus.SUCCEEDED, lastErrorCode: null },
        );
        expect(query).not.toHaveBeenCalled();
      },
    );

    it('is skipped when the job is no longer queued', async () => {
      update.mockResolvedValue({ affected: 0 });

      await expect(worker.processJob(job)).resolves.toBe('skipped');
    });

    it('schedules a retry when storage is unavailable', async () => {
      remove.mockResolvedValue({ status: 'unavailable' });
      query.mockResolvedValue([
        [{ attempts: 1, status: StorageCleanupJobStatus.QUEUED }],
        1,
      ]);

      await expect(worker.processJob(job)).resolves.toBe('retry');

      expect(update).not.toHaveBeenCalled();
      const [sql, params] = query.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain('attempts = attempts + 1');
      expect(params).toEqual([
        job.id,
        StorageCleanupJobStatus.QUEUED,
        CLEANUP_MAX_ATTEMPTS,
        StorageCleanupJobStatus.FAILED,
        CLEANUP_ERROR_STORAGE_UNAVAILABLE,
        CLEANUP_RETRY_DELAY_SECONDS,
      ]);
    });

    it('treats a throwing adapter like an unavailable storage', async () => {
      remove.mockRejectedValue(new Error('boom'));
      query.mockResolvedValue([
        [{ attempts: 1, status: StorageCleanupJobStatus.QUEUED }],
        1,
      ]);

      await expect(worker.processJob(job)).resolves.toBe('retry');
    });

    it('reports failed when the database moved the job to failed', async () => {
      remove.mockResolvedValue({ status: 'unavailable' });
      query.mockResolvedValue([
        [
          {
            attempts: CLEANUP_MAX_ATTEMPTS,
            status: StorageCleanupJobStatus.FAILED,
          },
        ],
        1,
      ]);

      await expect(worker.processJob(job)).resolves.toBe('failed');
    });

    it('is skipped when the failure update matches no queued job', async () => {
      remove.mockResolvedValue({ status: 'unavailable' });
      query.mockResolvedValue([[], 0]);

      await expect(worker.processJob(job)).resolves.toBe('skipped');
    });

    it('never logs the object key', async () => {
      const logs: string[] = [];
      const logger = (worker as unknown as { logger: Record<string, unknown> })
        .logger;
      for (const level of ['log', 'warn', 'error']) {
        logger[level] = (message: string) => logs.push(message);
      }

      await worker.processJob(job);
      remove.mockResolvedValue({ status: 'unavailable' });
      query.mockResolvedValue([
        [{ attempts: 5, status: StorageCleanupJobStatus.FAILED }],
        1,
      ]);
      await worker.processJob(job);

      expect(logs).toHaveLength(2);
      for (const message of logs) {
        expect(message).toContain(job.id);
        expect(message).not.toContain(job.objectKey);
      }
    });
  });

  describe('runOnce', () => {
    it('processes every claimed job in order', async () => {
      const second = { ...job, id: 'second', objectKey: 'avatars/b.webp' };
      query.mockResolvedValueOnce([[job, second], 2]);

      await expect(worker.runOnce()).resolves.toEqual([
        'succeeded',
        'succeeded',
      ]);
      expect(remove.mock.calls).toEqual([[job.objectKey], [second.objectKey]]);
    });

    it('defers the rest of the batch after the first unavailable', async () => {
      const second = { ...job, id: 'second', objectKey: 'avatars/b.webp' };
      const third = { ...job, id: 'third', objectKey: 'avatars/c.webp' };
      remove.mockResolvedValue({ status: 'unavailable' });
      query
        .mockResolvedValueOnce([[job, second, third], 3]) // claim
        .mockResolvedValueOnce([
          [{ attempts: 1, status: StorageCleanupJobStatus.QUEUED }],
          1,
        ]) // failure of the first job
        .mockResolvedValueOnce([[], 2]); // defer the other two

      await expect(worker.runOnce()).resolves.toEqual([
        'retry',
        'deferred',
        'deferred',
      ]);

      // Storage is called once, not three times.
      expect(remove).toHaveBeenCalledTimes(1);
      const [sql, params] = query.mock.calls[2] as [string, unknown[]];
      expect(sql).not.toContain('attempts');
      expect(params).toEqual([
        ['second', 'third'],
        StorageCleanupJobStatus.QUEUED,
        CLEANUP_RETRY_DELAY_SECONDS,
      ]);
    });

    it('does not defer anything when the failing job is the last one', async () => {
      remove.mockResolvedValue({ status: 'unavailable' });
      query.mockResolvedValueOnce([[job], 1]).mockResolvedValueOnce([
        [
          {
            attempts: CLEANUP_MAX_ATTEMPTS,
            status: StorageCleanupJobStatus.FAILED,
          },
        ],
        1,
      ]);

      await expect(worker.runOnce()).resolves.toEqual(['failed']);
      expect(query).toHaveBeenCalledTimes(2);
    });

    it('does nothing when no job is due', async () => {
      query.mockResolvedValue([[], 0]);

      await expect(worker.runOnce()).resolves.toEqual([]);
      expect(remove).not.toHaveBeenCalled();
    });
  });

  describe('tick', () => {
    it('swallows and logs a database error without the message', async () => {
      const error = jest.fn();
      (worker as unknown as { logger: { error: jest.Mock } }).logger.error =
        error;
      query.mockRejectedValue(new Error(`bad key ${job.objectKey}`));

      await expect(worker.tick()).resolves.toBeUndefined();

      expect(error).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalledWith(
        expect.stringContaining(job.objectKey),
      );
    });

    it('skips a tick while the previous run is still going', async () => {
      let finish!: (value: unknown) => void;
      query.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

      const first = worker.tick();
      await worker.tick();
      expect(query).toHaveBeenCalledTimes(1);

      finish([[], 0]);
      await first;
      query.mockResolvedValue([[], 0]);
      await worker.tick();
      expect(query).toHaveBeenCalledTimes(2);
    });
  });
});
