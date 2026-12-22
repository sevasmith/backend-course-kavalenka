import { Readable } from 'node:stream';

import { Logger } from '@nestjs/common';
import type { SchedulerRegistry } from '@nestjs/schedule';
import type { Repository } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';
import type { StorageAdapter } from '@/core/storage/storage.types';
import type { TransformationPendingArea } from './transformation-pending-area';
import {
  TRANSFORMATION_SAVE_INTERVAL_NAME,
  TransformationSaveWorker,
  type PendingSave,
} from './transformation-save.worker';
import { TransformationStorageAuditLogger } from './transformation-storage-audit.logger';
import type { Transformation } from './transformation.entity';

/**
 * The database is a fake that answers by the kind of statement, so these
 * tests cover the order of the steps and the state changes, not the SQL.
 */
describe('TransformationSaveWorker', () => {
  const config = {
    TRANSFORMATION_SAVE_INTERVAL_MS: 10_000,
    TRANSFORMATION_SAVE_BATCH_SIZE: 10,
    TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS: 86_400_000,
    TRANSFORMATION_SAVED_FILE_RETENTION_DAYS: 90,
  };

  const row = (n = 1, tooOld = false): PendingSave => ({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    userId: 'user-1',
    key: `transformations/${String(n).padStart(32, '0')}`,
    size: 3,
    tooOld,
  });

  /** Every step in the order it happened. */
  let steps: string[];
  let pending: PendingSave[];
  /** `false`: the row is no longer `pending` when the result is recorded. */
  let stillPending: boolean;
  let query: jest.Mock;
  let storage: { write: jest.Mock };
  let area: { read: jest.Mock; delete: jest.Mock };
  let addInterval: jest.Mock;
  let worker: TransformationSaveWorker;
  /** Every log line, whatever its level. */
  let lines: string[];

  const paramsOf = (start: string): unknown[] | undefined =>
    (query.mock.calls as [string, unknown[]][]).find(([sql]) =>
      sql.startsWith(start),
    )?.[1];

  beforeEach(() => {
    steps = [];
    pending = [row()];
    stillPending = true;
    query = jest.fn((sql: string) => {
      if (sql.startsWith('SELECT')) {
        return Promise.resolve(pending);
      }
      if (sql.startsWith('UPDATE')) {
        steps.push('available');
        return Promise.resolve([[], stillPending ? 1 : 0]);
      }
      if (sql.startsWith('WITH')) {
        steps.push('error');
        return Promise.resolve(stillPending ? [{ id: 'job' }] : []);
      }
      steps.push('cleanup');
      return Promise.resolve([]);
    });
    storage = {
      write: jest.fn(() => {
        steps.push('write');
        return Promise.resolve({ status: 'written' });
      }),
    };
    area = {
      read: jest.fn(() =>
        Promise.resolve({
          status: 'found',
          stream: Readable.from([Buffer.from('a,'), Buffer.from('b')]),
        }),
      ),
      delete: jest.fn(() => {
        steps.push('delete copy');
        return Promise.resolve({ status: 'found' });
      }),
    };
    addInterval = jest.fn();
    worker = new TransformationSaveWorker(
      { query } as unknown as Repository<Transformation>,
      storage as unknown as StorageAdapter,
      area as unknown as TransformationPendingArea,
      {
        get: (key: keyof typeof config) => config[key],
      } as unknown as ConfigService,
      { addInterval } as unknown as SchedulerRegistry,
      new TransformationStorageAuditLogger(),
    );
    lines = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((line: unknown) => void lines.push(String(line)));
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs every configured interval', () => {
    jest.useFakeTimers();
    try {
      const tick = jest.spyOn(worker, 'tick').mockResolvedValue();
      worker.onModuleInit();

      expect(addInterval).toHaveBeenCalledWith(
        TRANSFORMATION_SAVE_INTERVAL_NAME,
        expect.anything(),
      );
      jest.advanceTimersByTime(config.TRANSFORMATION_SAVE_INTERVAL_MS - 1);
      expect(tick).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(tick).toHaveBeenCalledTimes(1);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  describe('runOnce', () => {
    it('does nothing without pending rows', async () => {
      pending = [];

      await expect(worker.runOnce()).resolves.toEqual([]);
      expect(area.read).not.toHaveBeenCalled();
      expect(paramsOf('SELECT')).toEqual([86_400_000, 10]);
    });

    it('writes the object, then records available, then deletes the copy', async () => {
      await expect(worker.runOnce()).resolves.toEqual(['available']);

      expect(steps).toEqual(['write', 'available', 'delete copy']);
      expect(storage.write).toHaveBeenCalledWith(row().key, Buffer.from('a,b'));
      expect(paramsOf('UPDATE')).toEqual([
        row().id,
        row().key,
        'available',
        90,
      ]);
    });

    it('is still available when the copy can not be deleted', async () => {
      area.delete.mockResolvedValue({ status: 'unavailable' });

      await expect(worker.runOnce()).resolves.toEqual(['available']);
    });

    it.each([
      ['storage is unavailable', () => ({ status: 'unavailable' })],
      [
        'the adapter throws',
        () => {
          throw new Error('bug');
        },
      ],
    ])('keeps the row and the copy when %s', async (_name, write) => {
      storage.write.mockImplementation(async () => Promise.resolve(write()));

      await expect(worker.runOnce()).resolves.toEqual(['retry']);
      expect(steps).toEqual([]);
    });

    it('keeps the row when the copy can not be read now', async () => {
      area.read.mockResolvedValue({ status: 'unavailable' });

      await expect(worker.runOnce()).resolves.toEqual(['retry']);
      expect(steps).toEqual([]);
    });

    it('keeps the row when reading breaks in the middle', async () => {
      area.read.mockResolvedValue({
        status: 'found',
        stream: new Readable({
          read() {
            this.destroy(new Error('EIO'));
          },
        }),
      });

      await expect(worker.runOnce()).resolves.toEqual(['retry']);
      expect(steps).toEqual([]);
    });

    it('writes the same key again on the next run', async () => {
      storage.write.mockResolvedValueOnce({ status: 'unavailable' });

      await expect(worker.runOnce()).resolves.toEqual(['retry']);
      await expect(worker.runOnce()).resolves.toEqual(['available']);

      const keys = (storage.write.mock.calls as [string][]).map(([key]) => key);
      expect(keys).toEqual([row().key, row().key]);
    });

    it('repeats a write whose result was not recorded, under the same key', async () => {
      const answer = query.getMockImplementation() as (sql: string) => unknown;
      let databaseDown = true;
      query.mockImplementation((sql: string) =>
        databaseDown && sql.startsWith('UPDATE')
          ? Promise.reject(new Error('connection lost'))
          : answer(sql),
      );

      await expect(worker.runOnce()).rejects.toThrow('connection lost');
      databaseDown = false;
      await expect(worker.runOnce()).resolves.toEqual(['available']);

      // The copy survives the first run, and nothing is queued for cleanup.
      expect(steps).toEqual(['write', 'write', 'available', 'delete copy']);
      const write = [row().key, Buffer.from('a,b')];
      expect(storage.write.mock.calls).toEqual([write, write]);
    });

    it('tries the rest of the batch after a failed row', async () => {
      pending = [row(1), row(2)];
      storage.write.mockResolvedValueOnce({ status: 'unavailable' });

      await expect(worker.runOnce()).resolves.toEqual(['retry', 'available']);
    });

    it('records error when the copy is missing', async () => {
      area.read.mockResolvedValue({ status: 'not_found' });

      await expect(worker.runOnce()).resolves.toEqual(['error']);
      expect(storage.write).not.toHaveBeenCalled();
      expect(paramsOf('WITH')).toEqual([
        row().id,
        row().key,
        'error',
        'copy_missing',
        'orphan_upload',
      ]);
    });

    it('gives up on a row that is too old and deletes its copy', async () => {
      pending = [row(1, true)];
      storage.write.mockResolvedValue({ status: 'unavailable' });

      await expect(worker.runOnce()).resolves.toEqual(['error']);
      expect(steps).toEqual(['error', 'delete copy']);
      expect(paramsOf('WITH')).toContain('save_timed_out');
    });

    it('still saves an old row when storage is back', async () => {
      pending = [row(1, true)];

      await expect(worker.runOnce()).resolves.toEqual(['available']);
    });

    it('checks for an unused object when the row is no longer pending', async () => {
      stillPending = false;

      await expect(worker.runOnce()).resolves.toEqual(['skipped']);
      expect(steps).toEqual(['write', 'available', 'cleanup', 'delete copy']);
    });

    it('does not report error when another instance finished the row', async () => {
      stillPending = false;
      area.read.mockResolvedValue({ status: 'not_found' });

      await expect(worker.runOnce()).resolves.toEqual(['skipped']);
    });

    it.each([
      ['success', '', () => undefined],
      [
        'retry',
        ' reason=storage_unavailable',
        () => storage.write.mockResolvedValue({ status: 'unavailable' }),
      ],
      [
        'retry',
        ' reason=copy_unreadable',
        () => area.read.mockResolvedValue({ status: 'unavailable' }),
      ],
      [
        'error',
        ' reason=copy_missing',
        () => area.read.mockResolvedValue({ status: 'not_found' }),
      ],
      [
        'error',
        ' reason=save_timed_out',
        () => {
          pending = [row(1, true)];
          storage.write.mockResolvedValue({ status: 'unavailable' });
        },
      ],
    ])('writes one audit line: %s%s', async (result, reason, arrange) => {
      arrange();

      await worker.runOnce();

      expect(lines).toEqual([
        expect.stringMatching(
          new RegExp(
            `^transformation\\.storage action=save userId=user-1 transformationId=${row().id} size=3 result=${result}${reason} durationMs=\\d+$`,
          ),
        ),
      ]);
    });

    it.each([
      ['a written file', 'UPDATE', () => undefined],
      [
        'a missing copy',
        'WITH',
        () => area.read.mockResolvedValue({ status: 'not_found' }),
      ],
    ])(
      'logs a retry when the database fails to record %s',
      async (_name, statement, arrange) => {
        arrange();
        query.mockImplementation((sql: string) =>
          sql.startsWith(statement)
            ? Promise.reject(new Error(`key ${row().key}`))
            : Promise.resolve(pending),
        );

        await worker.tick();

        expect(lines).toEqual([
          expect.stringMatching(
            new RegExp(
              `^transformation\\.storage action=save userId=user-1 transformationId=${row().id} size=3 result=retry reason=database_unavailable durationMs=\\d+$`,
            ),
          ),
          'Transformation save run failed, error=Error',
        ]);
        // The next run needs the copy.
        expect(area.delete).not.toHaveBeenCalled();
      },
    );

    it('writes no audit line when the row was already finished', async () => {
      stillPending = false;

      await worker.runOnce();
      area.read.mockResolvedValue({ status: 'not_found' });
      await worker.runOnce();

      expect(lines).toEqual([]);
    });

    it('never logs the key', async () => {
      pending = [row(1), row(2, true), row(3)];
      storage.write
        .mockResolvedValueOnce({ status: 'unavailable' })
        .mockResolvedValueOnce({ status: 'unavailable' });

      await worker.runOnce();

      const all = lines.join('\n');
      expect(all).toContain(row(1).id);
      expect(all).not.toContain('transformations/');
    });
  });

  describe('tick', () => {
    it('never throws and logs only the error class', async () => {
      query.mockRejectedValue(new Error(`key ${row().key}`));

      await expect(worker.tick()).resolves.toBeUndefined();
      expect(lines).toEqual(['Transformation save run failed, error=Error']);
    });

    it('skips a tick while the previous run is still going', async () => {
      let finish: (rows: PendingSave[]) => void = () => undefined;
      query.mockReturnValueOnce(
        new Promise<PendingSave[]>((resolve) => {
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
