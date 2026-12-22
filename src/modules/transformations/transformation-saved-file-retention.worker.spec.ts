import { Logger } from '@nestjs/common';
import type { SchedulerRegistry } from '@nestjs/schedule';
import type { Repository } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';
import type { StorageAdapter } from '@/core/storage/storage.types';
import {
  SAVED_FILE_RETENTION_INTERVAL_NAME,
  SAVED_FILE_RETENTION_STARTUP_DELAY_MS,
  SAVED_FILE_RETENTION_STARTUP_TIMEOUT_NAME,
  TransformationSavedFileRetentionWorker,
} from './transformation-saved-file-retention.worker';
import type { Transformation } from './transformation.entity';

/**
 * The database is a list of expired rows: `SELECT` reads its start and
 * `UPDATE` removes rows from it, like clearing the deadline does.
 */
describe('TransformationSavedFileRetentionWorker', () => {
  const config = {
    TRANSFORMATION_SAVED_FILE_CLEANUP_BATCH_SIZE: 3,
    TRANSFORMATION_SAVED_FILE_CLEANUP_INTERVAL_MS: 86_400_000,
  };

  let expired: { id: string; key: string }[];
  /** Every storage and `UPDATE` call, in order. */
  let calls: string[];
  let query: jest.Mock;
  let deleteObject: jest.Mock;
  let addInterval: jest.Mock;
  let addTimeout: jest.Mock;
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  let worker: TransformationSavedFileRetentionWorker;

  const seed = (count: number): void => {
    expired = Array.from({ length: count }, (_, i) => ({
      id: `id-${i}`,
      key: `key-${i}`,
    }));
  };

  beforeEach(() => {
    seed(0);
    calls = [];
    query = jest.fn((sql: string, params: unknown[]) => {
      if (sql.trimStart().startsWith('SELECT')) {
        return Promise.resolve(expired.slice(0, params[0] as number));
      }
      const ids = params[0] as string[];
      calls.push(`clear ${ids.join(',')}`);
      const before = expired.length;
      expired = expired.filter(({ id }) => !ids.includes(id));
      return Promise.resolve([[], before - expired.length]);
    });
    deleteObject = jest.fn((key: string) => {
      calls.push(`delete ${key}`);
      return Promise.resolve({ status: 'found' });
    });
    addInterval = jest.fn();
    addTimeout = jest.fn();
    worker = new TransformationSavedFileRetentionWorker(
      { query } as unknown as Repository<Transformation>,
      { delete: deleteObject } as unknown as StorageAdapter,
      {
        get: (key: keyof typeof config) => config[key],
      } as unknown as ConfigService,
      { addInterval, addTimeout } as unknown as SchedulerRegistry,
    );
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs shortly after startup and then every interval', () => {
    jest.useFakeTimers();
    try {
      const tick = jest.spyOn(worker, 'tick').mockResolvedValue();
      worker.onModuleInit();

      expect(addInterval).toHaveBeenCalledWith(
        SAVED_FILE_RETENTION_INTERVAL_NAME,
        expect.anything(),
      );
      expect(addTimeout).toHaveBeenCalledWith(
        SAVED_FILE_RETENTION_STARTUP_TIMEOUT_NAME,
        expect.anything(),
      );

      jest.advanceTimersByTime(SAVED_FILE_RETENTION_STARTUP_DELAY_MS - 1);
      expect(tick).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(tick).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(
        config.TRANSFORMATION_SAVED_FILE_CLEANUP_INTERVAL_MS -
          SAVED_FILE_RETENTION_STARTUP_DELAY_MS,
      );
      expect(tick).toHaveBeenCalledTimes(2);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  describe('runOnce', () => {
    it('touches neither storage nor rows when nothing has expired', async () => {
      await expect(worker.runOnce()).resolves.toEqual({
        expired: 0,
        batches: 1,
        stopped: false,
      });
      expect(calls).toEqual([]);
    });

    it('deletes the objects first, then clears the rows as expired', async () => {
      seed(2);

      await expect(worker.runOnce()).resolves.toEqual({
        expired: 2,
        batches: 1,
        stopped: false,
      });
      expect(calls).toEqual([
        'delete key-0',
        'delete key-1',
        'clear id-0,id-1',
      ]);
      expect(query).toHaveBeenLastCalledWith(
        expect.stringContaining('stored_file_key = NULL'),
        [['id-0', 'id-1'], 'error', 'expired'],
      );
    });

    it('repeats full batches until a short one', async () => {
      seed(7);

      await expect(worker.runOnce()).resolves.toEqual({
        expired: 7,
        batches: 3,
        stopped: false,
      });
      expect(expired).toEqual([]);
    });

    it('counts a missing object as deleted', async () => {
      seed(1);
      deleteObject.mockResolvedValue({ status: 'not_found' });

      await expect(worker.runOnce()).resolves.toMatchObject({
        expired: 1,
        stopped: false,
      });
      expect(expired).toEqual([]);
    });

    it('stops on unavailable storage and keeps the rows not yet deleted', async () => {
      seed(5);
      deleteObject
        .mockResolvedValueOnce({ status: 'found' })
        .mockResolvedValueOnce({ status: 'unavailable' });

      await expect(worker.runOnce()).resolves.toEqual({
        expired: 1,
        batches: 1,
        stopped: true,
      });
      expect(deleteObject).toHaveBeenCalledTimes(2);
      expect(expired.map(({ id }) => id)).toEqual([
        'id-1',
        'id-2',
        'id-3',
        'id-4',
      ]);

      // The next run finishes the job.
      await expect(worker.runOnce()).resolves.toMatchObject({
        expired: 4,
        stopped: false,
      });
    });
  });

  describe('tick', () => {
    it('logs counts, never ids or keys', async () => {
      seed(3);
      deleteObject
        .mockResolvedValueOnce({ status: 'found' })
        .mockResolvedValueOnce({ status: 'unavailable' });

      await worker.tick();

      const lines = [log, warn]
        .flatMap((spy) => spy.mock.calls as string[][])
        .join('\n');
      expect(lines).toContain('expired=1, batches=1, stopped=true');
      expect(lines).toContain('reason=storage_unavailable');
      expect(lines).not.toMatch(/id-\d|key-\d/);
    });

    it('never throws, logs only the error class and can run again', async () => {
      query.mockRejectedValueOnce(new Error('SELECT secret-key'));

      await expect(worker.tick()).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith(
        'Transformation saved-file retention failed, error=Error',
      );

      seed(1);
      await worker.tick();
      expect(expired).toEqual([]);
    });

    it('skips a tick while the previous run is still going', async () => {
      const first = worker.tick();
      await worker.tick();
      await first;

      expect(query).toHaveBeenCalledTimes(1);
    });
  });
});
