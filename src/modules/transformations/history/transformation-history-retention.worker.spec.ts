import { Logger } from '@nestjs/common';
import type { SchedulerRegistry } from '@nestjs/schedule';
import type { Repository } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';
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
  let addInterval: jest.Mock;
  let addTimeout: jest.Mock;
  let worker: TransformationHistoryRetentionWorker;

  const ids = (count: number, from = 0): string[] =>
    Array.from(
      { length: count },
      (_, i) => `00000000-0000-4000-8000-${String(from + i).padStart(12, '0')}`,
    );

  /**
   * Answers `SELECT` with the next batch from `batches` and `DELETE` with
   * `[[], number of ids]`, like TypeORM does for a raw `DELETE`.
   */
  const serveBatches = (batches: string[][]): void => {
    const queue = [...batches];
    query.mockImplementation((sql: string, params: unknown[]) => {
      if (sql.trimStart().startsWith('SELECT')) {
        return Promise.resolve((queue.shift() ?? []).map((id) => ({ id })));
      }
      return Promise.resolve([[], (params[0] as string[]).length]);
    });
  };

  const sqlCalls = (verb: string) =>
    (query.mock.calls as [string, unknown[]][]).filter(([sql]) =>
      sql.trimStart().startsWith(verb),
    );

  beforeEach(() => {
    query = jest.fn();
    addInterval = jest.fn();
    addTimeout = jest.fn();
    worker = new TransformationHistoryRetentionWorker(
      { query } as unknown as Repository<Transformation>,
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
      expect(sqlCalls('DELETE')).toHaveLength(0);
    });

    it('passes the retention days and the batch size as parameters', async () => {
      serveBatches([]);

      await worker.runOnce();

      const [sql, params] = sqlCalls('SELECT')[0];
      expect(sql).toContain('created_at < now() - make_interval(days => $1)');
      expect(sql).toContain('ORDER BY created_at');
      expect(params).toEqual([90, 3]);
    });

    it('repeats full batches and stops after a short one', async () => {
      const first = ids(3);
      const second = ids(3, 3);
      const last = ids(1, 6);
      serveBatches([first, second, last]);

      await expect(worker.runOnce()).resolves.toEqual({
        deleted: 7,
        batches: 3,
        stopped: false,
      });
      expect(sqlCalls('SELECT')).toHaveLength(3);
      expect(sqlCalls('DELETE').map(([, params]) => params[0])).toEqual([
        first,
        second,
        last,
      ]);
    });

    it('makes one more select after a full last batch and stops on an empty one', async () => {
      serveBatches([ids(3)]);

      await expect(worker.runOnce()).resolves.toEqual({
        deleted: 3,
        batches: 2,
        stopped: false,
      });
    });

    it('counts only the rows it deleted (another instance took the rest)', async () => {
      // Two old rows, both already deleted by another instance.
      query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql.trimStart().startsWith('SELECT')
            ? ids(2).map((id) => ({ id }))
            : [[], 0],
        ),
      );

      await expect(worker.runOnce()).resolves.toEqual({
        deleted: 0,
        batches: 1,
        stopped: false,
      });
    });

    it('deletes the saved objects before the rows', async () => {
      serveBatches([ids(2)]);
      const order: string[] = [];
      const objects = jest
        .spyOn(
          worker as unknown as {
            deleteSavedObjects: (ids: string[]) => Promise<boolean>;
          },
          'deleteSavedObjects',
        )
        .mockImplementation(() => {
          order.push('objects');
          return Promise.resolve(true);
        });
      const sqlImpl = query.getMockImplementation() as (
        sql: string,
        params: unknown[],
      ) => Promise<unknown>;
      query.mockImplementation((sql: string, params: unknown[]) => {
        if (sql.trimStart().startsWith('DELETE')) {
          order.push('rows');
        }
        return sqlImpl(sql, params);
      });

      await worker.runOnce();

      expect(objects).toHaveBeenCalledWith(ids(2));
      expect(order).toEqual(['objects', 'rows']);
    });

    it('keeps the rows and stops when the saved objects could not be deleted', async () => {
      serveBatches([ids(3), ids(3, 3)]);
      jest
        .spyOn(
          worker as unknown as {
            deleteSavedObjects: (ids: string[]) => Promise<boolean>;
          },
          'deleteSavedObjects',
        )
        .mockResolvedValue(false);

      await expect(worker.runOnce()).resolves.toEqual({
        deleted: 0,
        batches: 1,
        stopped: true,
      });
      expect(sqlCalls('DELETE')).toHaveLength(0);
    });
    it('keeps what earlier batches deleted when storage fails on a later one', async () => {
      serveBatches([ids(3), ids(3, 3)]);
      jest
        .spyOn(
          worker as unknown as {
            deleteSavedObjects: (ids: string[]) => Promise<boolean>;
          },
          'deleteSavedObjects',
        )
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      await expect(worker.runOnce()).resolves.toEqual({
        deleted: 3,
        batches: 2,
        stopped: true,
      });
      expect(sqlCalls('DELETE').map(([, params]) => params[0])).toEqual([
        ids(3),
      ]);
    });

    it('deletes a batch by its ids as one parameter, never in the SQL text', async () => {
      const batch = ids(2);
      serveBatches([batch]);

      await worker.runOnce();

      const [[sql, params]] = sqlCalls('DELETE');
      expect(sql).toContain('id = ANY($1::uuid[])');
      expect(params).toEqual([batch]);
      for (const id of batch) {
        expect(sql).not.toContain(id);
      }
    });
  });

  describe('tick', () => {
    it('logs counts only', async () => {
      const oldIds = ids(2);
      serveBatches([oldIds]);
      const log = jest.spyOn(Logger.prototype, 'log');

      await worker.tick();

      const line = String(log.mock.calls[0][0]);
      expect(line).toContain('deleted=2');
      expect(line).toContain('batches=1');
      for (const id of oldIds) {
        expect(line).not.toContain(id);
      }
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
