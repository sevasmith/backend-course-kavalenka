import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';

import { Logger } from '@nestjs/common';
import type { SchedulerRegistry } from '@nestjs/schedule';
import type { Repository } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';
import type { SizedStream, StorageAdapter } from '@/core/storage/storage.types';
import type { TransformationPendingArea } from './transformation-pending-area';
import {
  ORPHAN_COPY_MIN_AGE_MS,
  SAVE_EXPIRE_BATCH_SIZE,
  SAVE_SCAN_PAGE_SIZE,
  TRANSFORMATION_SAVE_INTERVAL_NAME,
  TransformationSaveWorker,
  type CopyRow,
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

  const row = (n = 1, status: CopyRow['status'] = 'pending'): CopyRow => ({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    userId: 'user-1',
    key: `transformations/${String(n).padStart(32, '0')}`,
    size: 3,
    status,
  });

  /** Every step in the order it happened. */
  let steps: string[];
  /** The waiting folder. */
  let copies: string[];
  /** The rows the database has. */
  let rows: CopyRow[];
  /** What the next expiry step gives up on. */
  let tooOld: PendingSave[];
  /** `false`: another process holds the claim. */
  let claimed: boolean;
  /** Whether the row is `pending` when it is claimed / when it is recorded. */
  let pendingAtClaim: boolean;
  let stillPending: boolean;
  /** The copies' contents and the last opened stream. */
  let openCopy: () => Readable;
  let stream: Readable;
  let query: jest.Mock;
  let storage: { write: jest.Mock };
  let area: {
    listKeys: jest.Mock;
    ageMs: jest.Mock;
    read: jest.Mock;
    delete: jest.Mock;
  };
  let addInterval: jest.Mock;
  let worker: TransformationSaveWorker;
  /** Every log line, whatever its level. */
  let lines: string[];

  const callsOf = (start: string): unknown[][] =>
    (query.mock.calls as [string, unknown[]][])
      .filter(([sql]) => sql.startsWith(start))
      .map(([, params]) => params);
  const paramsOf = (start: string): unknown[] | undefined => callsOf(start)[0];
  const savedKeys = (): string[] =>
    (storage.write.mock.calls as [string][]).map(([key]) => key);

  /** Statements, by how they start. */
  const FIND_ROWS = 'SELECT id, user_id';
  const CLAIM = 'SELECT pg_try_advisory_xact_lock';
  const IS_PENDING = 'SELECT id FROM';
  const RECORD = 'UPDATE';
  const CLEANUP = 'INSERT';
  const EXPIRE = 'WITH old';

  beforeEach(() => {
    steps = [];
    copies = [row().key];
    rows = [row()];
    tooOld = [];
    claimed = true;
    pendingAtClaim = true;
    stillPending = true;
    openCopy = () => Readable.from([Buffer.from('a,'), Buffer.from('b')]);
    query = jest.fn((sql: string, params: unknown[]) => {
      const answer = (): unknown => {
        if (sql.startsWith(FIND_ROWS)) {
          return rows.filter(({ key }) =>
            (params[0] as string[]).includes(key),
          );
        }
        if (sql.startsWith(CLAIM)) {
          return [{ claimed }];
        }
        if (sql.startsWith(IS_PENDING)) {
          return pendingAtClaim ? [{ id: params[0] }] : [];
        }
        if (sql.startsWith(RECORD)) {
          steps.push('available');
          return [[], stillPending ? 1 : 0];
        }
        if (sql.startsWith(CLEANUP)) {
          steps.push('cleanup');
          return (params[0] as string[]).map((key) => ({ key }));
        }
        if (sql.startsWith(EXPIRE)) {
          return tooOld.splice(0);
        }
        throw new Error(`Unexpected statement: ${sql}`);
      };
      return Promise.resolve(answer());
    });
    storage = {
      write: jest.fn(() => {
        steps.push('write');
        return Promise.resolve({ status: 'written' });
      }),
    };
    area = {
      listKeys: jest.fn(() =>
        Promise.resolve({ status: 'listed', keys: [...copies] }),
      ),
      ageMs: jest.fn(() => Promise.resolve(0)),
      read: jest.fn(() => {
        stream = openCopy();
        return Promise.resolve({ status: 'found', stream, size: 3 });
      }),
      delete: jest.fn(() => {
        steps.push('delete copy');
        return Promise.resolve({ status: 'found' });
      }),
    };
    addInterval = jest.fn();
    const manager = {
      query,
      transaction: async (work: (manager: unknown) => Promise<unknown>) => {
        const result = await work({ query });
        steps.push('commit');
        return result;
      },
    };
    worker = new TransformationSaveWorker(
      { query, manager } as unknown as Repository<Transformation>,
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

  describe('saving the copies in its own folder', () => {
    it('only looks for too old rows when the folder is empty', async () => {
      copies = [];

      await expect(worker.runOnce()).resolves.toEqual([]);

      expect(query).toHaveBeenCalledTimes(1);
      expect(paramsOf(EXPIRE)).toEqual([
        86_400_000,
        SAVE_EXPIRE_BATCH_SIZE,
        'error',
        'save_timed_out',
        'orphan_upload',
      ]);
    });

    it('asks only for the rows of its own copies', async () => {
      // Row 2 is `pending` too, but its copy is on another instance.
      rows = [row(1), row(2)];

      await expect(worker.runOnce()).resolves.toEqual(['available']);

      expect(callsOf(FIND_ROWS)).toEqual([[[row(1).key]]]);
      expect(savedKeys()).toEqual([row(1).key]);
    });

    it('streams the copy with its size, records available, commits, then deletes the copy', async () => {
      await expect(worker.runOnce()).resolves.toEqual(['available']);

      expect(steps).toEqual(['write', 'available', 'commit', 'delete copy']);
      expect(storage.write).toHaveBeenCalledWith(row().key, {
        stream,
        size: 3,
      });
      expect(paramsOf(RECORD)).toEqual([row().id, row().key, 'available', 90]);
    });

    it('is still available when the copy can not be deleted', async () => {
      area.delete.mockResolvedValue({ status: 'unavailable' });

      await expect(worker.runOnce()).resolves.toEqual(['available']);
    });

    it.each([
      ['another process is saving the row', () => (claimed = false)],
      ['the row was finished before the claim', () => (pendingAtClaim = false)],
      [
        'the copy is gone',
        () => area.read.mockResolvedValue({ status: 'not_found' }),
      ],
    ])('writes and logs nothing when %s', async (_name, arrange) => {
      arrange();

      await expect(worker.runOnce()).resolves.toEqual(['skipped']);

      expect(steps).toEqual(['commit']);
      expect(lines).toEqual([]);
    });

    it.each([
      ['storage is unavailable', () => ({ status: 'unavailable' })],
      [
        'the adapter throws',
        () => {
          throw new Error('bug');
        },
      ],
    ])(
      'keeps the row and the copy, and closes the file, when %s',
      async (_name, write) => {
        storage.write.mockImplementation(async () => Promise.resolve(write()));

        await expect(worker.runOnce()).resolves.toEqual(['retry']);
        expect(steps).toEqual(['commit']);
        expect(stream.destroyed).toBe(true);
      },
    );

    it('keeps the row when the copy can not be read now', async () => {
      area.read.mockResolvedValue({ status: 'unavailable' });

      await expect(worker.runOnce()).resolves.toEqual(['retry']);
      expect(steps).toEqual(['commit']);
    });

    it('never uploads a copy that is not output_size bytes long', async () => {
      rows = [{ ...row(), size: 4 }];

      await expect(worker.runOnce()).resolves.toEqual(['retry']);
      expect(storage.write).not.toHaveBeenCalled();
      expect(stream.destroyed).toBe(true);
      expect(lines[0]).toContain('reason=copy_size_mismatch');
    });

    it('blames the local disk when reading breaks in the middle', async () => {
      openCopy = () =>
        new Readable({
          read() {
            this.destroy(new Error('EIO'));
          },
        });
      storage.write.mockImplementation(async (_key, data: SizedStream) => {
        await finished(data.stream.resume()).catch(() => undefined);
        return { status: 'unavailable' };
      });

      await expect(worker.runOnce()).resolves.toEqual(['retry']);
      expect(lines[0]).toContain('reason=copy_unreadable');
    });

    it('writes the same key again on the next run, with a new stream', async () => {
      storage.write.mockResolvedValueOnce({ status: 'unavailable' });

      await expect(worker.runOnce()).resolves.toEqual(['retry']);
      await expect(worker.runOnce()).resolves.toEqual(['available']);

      expect(savedKeys()).toEqual([row().key, row().key]);
      expect(area.read).toHaveBeenCalledTimes(2);
    });

    it('repeats a write whose result was not recorded, under the same key', async () => {
      const answer = query.getMockImplementation() as (
        sql: string,
        params: unknown[],
      ) => unknown;
      let databaseDown = true;
      query.mockImplementation((sql: string, params: unknown[]) =>
        databaseDown && sql.startsWith(RECORD)
          ? Promise.reject(new Error('connection lost'))
          : answer(sql, params),
      );

      await expect(worker.runOnce()).rejects.toThrow('connection lost');
      databaseDown = false;
      await expect(worker.runOnce()).resolves.toEqual(['available']);

      // The copy survives the first run, and nothing is queued for cleanup.
      expect(steps).toEqual([
        'write',
        'write',
        'available',
        'commit',
        'delete copy',
      ]);
    });

    it('queues the object for cleanup when the row was finished during the write', async () => {
      stillPending = false;

      await expect(worker.runOnce()).resolves.toEqual(['skipped']);
      expect(steps).toEqual([
        'write',
        'available',
        'cleanup',
        'commit',
        'delete copy',
      ]);
      expect(paramsOf(CLEANUP)).toEqual([[row().key], 'orphan_upload']);
      expect(lines).toEqual([]);
    });
  });

  describe('a full folder', () => {
    beforeEach(() => {
      config.TRANSFORMATION_SAVE_BATCH_SIZE = 2;
    });
    afterEach(() => {
      config.TRANSFORMATION_SAVE_BATCH_SIZE = 10;
    });

    it('saves at most one batch per run', async () => {
      rows = [row(1), row(2), row(3)];
      copies = rows.map(({ key }) => key);

      await expect(worker.runOnce()).resolves.toHaveLength(2);
    });

    it('tries every other file before a failing one again', async () => {
      rows = [row(1), row(2), row(3), row(4), row(5)];
      copies = rows.map(({ key }) => key);
      // The first batch always fails; without a turn for the others it would
      // block them forever.
      storage.write.mockImplementation((key: string) => {
        const broken = key === row(1).key || key === row(2).key;
        return Promise.resolve({
          status: broken ? 'unavailable' : 'written',
        });
      });
      area.delete.mockImplementation((key: string) => {
        copies = copies.filter((copy) => copy !== key);
        return Promise.resolve({ status: 'found' });
      });

      await worker.runOnce();
      await worker.runOnce();
      await worker.runOnce();

      expect(savedKeys()).toEqual(
        [row(1), row(2), row(3), row(4), row(5), row(1)].map(({ key }) => key),
      );
    });

    it('looks up a bounded page per run and reaches the last copy', async () => {
      const last = 2 * SAVE_SCAN_PAGE_SIZE + 1;
      copies = Array.from({ length: last }, (_, i) => row(i + 1).key);
      rows = [row(last)];

      await expect(worker.runOnce()).resolves.toEqual([]);
      await expect(worker.runOnce()).resolves.toEqual([]);
      await expect(worker.runOnce()).resolves.toEqual(['available']);

      for (const [keys] of callsOf(FIND_ROWS) as [string[]][]) {
        expect(keys).toHaveLength(SAVE_SCAN_PAGE_SIZE);
      }
    });
  });

  describe('leftover copies', () => {
    it('deletes the copy of a row that is already saved, and keeps its object', async () => {
      rows = [row(1, 'available')];

      await expect(worker.runOnce()).resolves.toEqual([]);

      expect(area.delete).toHaveBeenCalledWith(row().key);
      expect(paramsOf(CLEANUP)).toBeUndefined();
      expect(lines).toEqual(['Transformation save leftovers deleted, count=1']);
    });

    it('keeps a young copy without a row: its insert may not be committed yet', async () => {
      rows = [];
      area.ageMs.mockResolvedValue(ORPHAN_COPY_MIN_AGE_MS - 1);

      await worker.runOnce();

      expect(steps).toEqual([]);
    });

    it('deletes an old copy without a row, after queueing its object', async () => {
      rows = [];
      area.ageMs.mockResolvedValue(ORPHAN_COPY_MIN_AGE_MS + 1);

      await worker.runOnce();

      expect(steps).toEqual(['cleanup', 'delete copy']);
      expect(paramsOf(CLEANUP)).toEqual([[row().key], 'orphan_upload']);
    });

    it('keeps an old copy whose row appeared after all', async () => {
      rows = [];
      area.ageMs.mockResolvedValue(ORPHAN_COPY_MIN_AGE_MS + 1);
      const answer = query.getMockImplementation() as (
        sql: string,
        params: unknown[],
      ) => unknown;
      // The cleanup statement checks again that no row has the key.
      query.mockImplementation((sql: string, params: unknown[]) =>
        sql.startsWith(CLEANUP) ? Promise.resolve([]) : answer(sql, params),
      );

      await worker.runOnce();

      expect(area.delete).not.toHaveBeenCalled();
    });
  });

  describe('giving up on old rows', () => {
    it('logs each one and deletes its local copy', async () => {
      copies = [];
      tooOld = [row(1), row(2)];

      await expect(worker.runOnce()).resolves.toEqual(['error', 'error']);

      expect(area.delete.mock.calls).toEqual([[row(1).key], [row(2).key]]);
      expect(lines).toEqual(
        [row(1), row(2)].map(
          ({ id }) =>
            `transformation.storage action=save userId=user-1 transformationId=${id} size=3 result=error reason=save_timed_out`,
        ),
      );
    });

    it('works when its own folder can not be read', async () => {
      area.listKeys.mockResolvedValue({ status: 'unavailable' });
      tooOld = [row(2)];

      await expect(worker.runOnce()).resolves.toEqual(['error']);
    });

    it('first tries to save the copy once more', async () => {
      const answer = query.getMockImplementation() as (
        sql: string,
        params: unknown[],
      ) => unknown;
      query.mockImplementation((sql: string, params: unknown[]) => {
        if (sql.startsWith(EXPIRE)) {
          steps.push('expire');
        }
        return answer(sql, params);
      });

      await expect(worker.runOnce()).resolves.toEqual(['available']);
      expect(steps).toEqual([
        'write',
        'available',
        'commit',
        'delete copy',
        'expire',
      ]);
    });
  });

  describe('the log', () => {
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
      ['claim a row', CLAIM],
      ['record a written file', RECORD],
    ])('logs a retry when the database fails to %s', async (_name, failing) => {
      const answer = query.getMockImplementation() as (
        sql: string,
        params: unknown[],
      ) => unknown;
      query.mockImplementation((sql: string, params: unknown[]) =>
        sql.startsWith(failing)
          ? Promise.reject(new Error(`key ${row().key}`))
          : answer(sql, params),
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
    });

    it('never has the key', async () => {
      rows = [row(1), row(2), row(3), row(4, 'available')];
      copies = rows.map(({ key }) => key);
      tooOld = [row(5)];
      storage.write.mockResolvedValueOnce({ status: 'unavailable' });
      area.delete.mockResolvedValueOnce({ status: 'unavailable' });

      await worker.runOnce();

      const all = lines.join('\n');
      expect(all).toContain(row(1).id);
      expect(all).toContain(row(5).id);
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
      let finish: (rows: CopyRow[]) => void = () => undefined;
      query.mockReturnValueOnce(
        new Promise<CopyRow[]>((resolve) => {
          finish = resolve;
        }),
      );

      const first = worker.tick();
      await worker.tick();
      expect(area.listKeys).toHaveBeenCalledTimes(1);

      finish([]);
      await first;
    });
  });
});
