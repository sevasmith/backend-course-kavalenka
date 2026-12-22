import { Logger } from '@nestjs/common';
import type { SchedulerRegistry } from '@nestjs/schedule';
import type { Repository } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';
import type {
  RemovableTransformation,
  TransformationRemover,
} from '../transformation-remover';
import type { Transformation } from '../transformation.entity';
import {
  HISTORY_RETENTION_INTERVAL_NAME,
  HISTORY_RETENTION_STARTUP_DELAY_MS,
  HISTORY_RETENTION_STARTUP_TIMEOUT_NAME,
  TransformationHistoryRetentionWorker,
} from './transformation-history-retention.worker';

/**
 * The SQL itself runs against a real database in the e2e tests. Here: the
 * batching, the order (objects before rows), the config values reaching
 * the SQL, and that errors never escape the timer tick.
 */
describe('TransformationHistoryRetentionWorker', () => {
  const config = {
    TRANSFORMATION_HISTORY_RETENTION_DAYS: 90,
    TRANSFORMATION_HISTORY_CLEANUP_BATCH_SIZE: 3,
    TRANSFORMATION_HISTORY_CLEANUP_INTERVAL_MS: 86_400_000,
  };

  let query: jest.Mock;
  let deleteSavedObjects: jest.Mock;
  let deleteRows: jest.Mock;
  let addInterval: jest.Mock;
  let addTimeout: jest.Mock;
  let worker: TransformationHistoryRetentionWorker;

  const rows = (count: number, from = 0): RemovableTransformation[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `id-${from + i}`,
      userId: 'user-1',
      key: `key-${from + i}`,
      size: 5,
      storageStatus: 'available',
    }));

  /** Each `SELECT` answers with the next batch, then with no rows. */
  const serveBatches = (batches: RemovableTransformation[][]): void => {
    const queue = [...batches];
    query.mockImplementation(() => Promise.resolve(queue.shift() ?? []));
  };

  beforeEach(() => {
    query = jest.fn();
    deleteSavedObjects = jest.fn().mockResolvedValue(true);
    deleteRows = jest.fn((batch: unknown[]) => Promise.resolve(batch.length));
    addInterval = jest.fn();
    addTimeout = jest.fn();
    worker = new TransformationHistoryRetentionWorker(
      { query } as unknown as Repository<Transformation>,
      { deleteSavedObjects, deleteRows } as unknown as TransformationRemover,
      {
        get: (key: keyof typeof config) => config[key],
      } as unknown as ConfigService,
      { addInterval, addTimeout } as unknown as SchedulerRegistry,
    );
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('onModuleInit', () => {
    let tick: jest.SpyInstance;

    beforeEach(() => {
      jest.useFakeTimers();
      worker.onModuleInit();
      tick = jest.spyOn(worker, 'tick').mockResolvedValue();
    });

    afterEach(() => {
      jest.clearAllTimers();
      jest.useRealTimers();
    });

    it('registers both timers in the scheduler, so shutdown clears them', () => {
      expect(addInterval).toHaveBeenCalledWith(
        HISTORY_RETENTION_INTERVAL_NAME,
        expect.anything(),
      );
      expect(addTimeout).toHaveBeenCalledWith(
        HISTORY_RETENTION_STARTUP_TIMEOUT_NAME,
        expect.anything(),
      );
    });

    it('runs once shortly after startup, not at once', () => {
      expect(HISTORY_RETENTION_STARTUP_DELAY_MS).toBeLessThan(
        config.TRANSFORMATION_HISTORY_CLEANUP_INTERVAL_MS,
      );

      jest.advanceTimersByTime(HISTORY_RETENTION_STARTUP_DELAY_MS - 1);
      expect(tick).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(tick).toHaveBeenCalledTimes(1);
    });

    it('then runs again every configured interval', () => {
      jest.advanceTimersByTime(
        config.TRANSFORMATION_HISTORY_CLEANUP_INTERVAL_MS - 1,
      );
      // Only the startup run so far.
      expect(tick).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1);
      expect(tick).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(
        config.TRANSFORMATION_HISTORY_CLEANUP_INTERVAL_MS,
      );
      expect(tick).toHaveBeenCalledTimes(3);
    });
  });

  describe('runOnce', () => {
    it('does nothing when there are no old rows', async () => {
      serveBatches([]);

      await expect(worker.runOnce()).resolves.toEqual({
        deleted: 0,
        batches: 1,
        stopped: false,
      });
      expect(deleteSavedObjects).not.toHaveBeenCalled();
      expect(deleteRows).not.toHaveBeenCalled();
    });

    it('passes the retention days and the batch size as parameters', async () => {
      serveBatches([]);

      await worker.runOnce();

      const [sql, params] = query.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain('created_at < now() - make_interval(days => $1)');
      expect(sql).toContain('ORDER BY created_at');
      expect(params).toEqual([90, 3]);
    });

    it('repeats full batches and stops after a short one', async () => {
      const batches = [rows(3), rows(3, 3), rows(1, 6)];
      serveBatches(batches);

      await expect(worker.runOnce()).resolves.toEqual({
        deleted: 7,
        batches: 3,
        stopped: false,
      });
      expect(query).toHaveBeenCalledTimes(3);
      expect(deleteRows.mock.calls).toEqual(batches.map((batch) => [batch]));
    });

    it('makes one more select after a full last batch and stops on an empty one', async () => {
      serveBatches([rows(3)]);

      await expect(worker.runOnce()).resolves.toEqual({
        deleted: 3,
        batches: 2,
        stopped: false,
      });
    });

    it('counts only the rows it deleted (another instance took the rest)', async () => {
      serveBatches([rows(2)]);
      deleteRows.mockResolvedValue(0);

      await expect(worker.runOnce()).resolves.toEqual({
        deleted: 0,
        batches: 1,
        stopped: false,
      });
    });

    it('deletes the saved objects before the rows', async () => {
      serveBatches([rows(2)]);

      await worker.runOnce();

      expect(deleteSavedObjects).toHaveBeenCalledWith(
        rows(2),
        'history_retention',
      );
      expect(deleteSavedObjects.mock.invocationCallOrder[0]).toBeLessThan(
        deleteRows.mock.invocationCallOrder[0],
      );
    });

    it('keeps the rows and stops when the saved objects could not be deleted', async () => {
      serveBatches([rows(3), rows(3, 3)]);
      deleteSavedObjects.mockResolvedValue(false);

      await expect(worker.runOnce()).resolves.toEqual({
        deleted: 0,
        batches: 1,
        stopped: true,
      });
      expect(deleteRows).not.toHaveBeenCalled();
    });

    it('keeps what earlier batches deleted when storage fails on a later one', async () => {
      serveBatches([rows(3), rows(3, 3)]);
      deleteSavedObjects
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      await expect(worker.runOnce()).resolves.toEqual({
        deleted: 3,
        batches: 2,
        stopped: true,
      });
      expect(deleteRows.mock.calls).toEqual([[rows(3)]]);
    });
  });

  describe('tick', () => {
    it('logs counts only, never ids or keys', async () => {
      serveBatches([rows(2)]);
      const log = jest.spyOn(Logger.prototype, 'log');

      await worker.tick();

      const line = String(log.mock.calls[0][0]);
      expect(line).toContain('deleted=2');
      expect(line).toContain('batches=1');
      expect(line).not.toMatch(/id-\d|key-\d/);
    });

    it('never throws and logs only the error class', async () => {
      const secret = '6d1f0c2a-3b4e-4f5a-8b9c-0d1e2f3a4b5c';
      query.mockRejectedValue(
        new Error(`DELETE FROM transformations WHERE id = '${secret}'`),
      );
      const error = jest.spyOn(Logger.prototype, 'error');

      await expect(worker.tick()).resolves.toBeUndefined();

      expect(error).toHaveBeenCalledWith(
        'Transformation history retention failed, error=Error',
      );
    });

    it('skips a tick while the previous run is still going', async () => {
      let finish: (rows: unknown[]) => void = () => undefined;
      query.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );

      const first = worker.tick();
      await worker.tick();
      expect(query).toHaveBeenCalledTimes(1);

      finish([]);
      await first;
    });
  });
});
