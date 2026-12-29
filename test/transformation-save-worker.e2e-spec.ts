import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import type { SchedulerRegistry } from '@nestjs/schedule';
import type { DataSource, Repository } from 'typeorm';

import type { ConfigService } from '../src/core/config/config.service';
import { LocalStorageAdapter } from '../src/core/storage/local-storage.adapter';
import type {
  StorageWriteData,
  StorageWriteResult,
} from '../src/core/storage/storage.types';
import { generateSavedResultKey } from '../src/modules/transformations/saved-result-key';
import { TransformationPendingArea } from '../src/modules/transformations/transformation-pending-area';
import {
  ORPHAN_COPY_MIN_AGE_MS,
  TransformationSaveWorker,
} from '../src/modules/transformations/transformation-save.worker';
import { TransformationStorageAuditLogger } from '../src/modules/transformations/transformation-storage-audit.logger';
import type { Transformation } from '../src/modules/transformations/transformation.entity';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * The save worker of several instances (2.4) on one real database and one
 * storage: no app, only the workers, each with its own waiting folder unless
 * the test says otherwise. The life of a file over HTTP is tested in
 * `transformation-save-errors`.
 */
const DB_NAME = 'app_e2e_transformation_save_worker';
const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CONTENT = 'a saved result';

/** Counts the writes; `hold()` stops the next one before it starts. */
class CountingStorage extends LocalStorageAdapter {
  writes: string[] = [];
  answer: 'unavailable' | null = null;
  private held: Promise<void> | null = null;
  private onHeld: () => void = () => undefined;

  /** `started` resolves when a write waits; `release` lets it go on. */
  hold(): { started: Promise<void>; release: () => void } {
    let release: () => void = () => undefined;
    this.held = new Promise((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (this.onHeld = resolve));
    return { started, release };
  }

  override async write(
    key: string,
    data: StorageWriteData,
  ): Promise<StorageWriteResult> {
    this.writes.push(key);
    if (this.held) {
      const held = this.held;
      this.held = null;
      this.onHeld();
      await held;
    }
    return this.answer ? { status: this.answer } : super.write(key, data);
  }
}

interface Instance {
  dir: string;
  area: TransformationPendingArea;
  worker: TransformationSaveWorker;
}

describe('Save workers of several instances (e2e)', () => {
  let db: DataSource;
  let filesDir: string;
  let storage: CountingStorage;
  let userId: string;
  let one: Instance;
  let two: Instance;

  const createInstance = async (dir: string): Promise<Instance> => {
    const settings: Record<string, unknown> = {
      TRANSFORMATION_SAVE_PENDING_DIR: dir,
      TRANSFORMATION_SAVE_BATCH_SIZE: 10,
      TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS: PENDING_MAX_AGE_MS,
      TRANSFORMATION_SAVED_FILE_RETENTION_DAYS: 90,
    };
    const config = {
      get: (key: string) => settings[key],
    } as unknown as ConfigService;
    const area = new TransformationPendingArea(config);
    await area.onModuleInit();
    const worker = new TransformationSaveWorker(
      {
        query: (sql: string, params?: unknown[]) => db.query(sql, params),
        manager: db.manager,
      } as unknown as Repository<Transformation>,
      storage,
      area,
      config,
      {} as SchedulerRegistry,
      new TransformationStorageAuditLogger(),
    );
    return { dir, area, worker };
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    db = await createTestDatabase(DB_NAME);
    const rows: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status)
       VALUES ('owner@save-worker.e2e.test', 'not-a-real-hash', 'active')
       RETURNING id`,
    );
    userId = rows[0].id;
  });

  beforeEach(async () => {
    await db.query('DELETE FROM transformations');
    await db.query('DELETE FROM storage_cleanup_jobs');
    filesDir = mkdtempSync(join(tmpdir(), 'transformation-save-worker-e2e-'));
    mkdirSync(join(filesDir, 'storage'));
    storage = new CountingStorage(join(filesDir, 'storage'));
    one = await createInstance(join(filesDir, 'one'));
    two = await createInstance(join(filesDir, 'two'));
  });

  afterEach(() => rmSync(filesDir, { recursive: true, force: true }));

  afterAll(async () => {
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
  });

  const putCopy = async (instance: Instance): Promise<string> => {
    const key = generateSavedResultKey();
    const source = join(filesDir, `source-${randomUUID()}`);
    writeFileSync(source, CONTENT);
    await instance.area.put(key, source);
    return key;
  };

  const insertPending = (
    key: string,
    ageMs = 0,
    connection: Pick<DataSource, 'query'> = db,
  ): Promise<unknown> =>
    connection.query(
      `INSERT INTO transformations
         (user_id, type, source_format, target_format, status, input_size,
          output_size, duration_ms, created_at, completed_at,
          storage_status, stored_file_key)
       VALUES ($1, 'file', 'csv', 'json', 'success', 1, $2, 1,
               now() - make_interval(secs => $3::float8 / 1000),
               now() - make_interval(secs => $3::float8 / 1000), 'pending', $4)`,
      [userId, CONTENT.length, ageMs, key],
    );

  /** What `save=true` leaves behind on this instance. */
  const convertOn = async (instance: Instance, ageMs = 0): Promise<string> => {
    const key = await putCopy(instance);
    await insertPending(key, ageMs);
    return key;
  };

  const makeCopyOld = (instance: Instance, key: string): void => {
    const time = new Date(Date.now() - ORPHAN_COPY_MIN_AGE_MS - 60_000);
    utimesSync(join(instance.dir, key), time, time);
  };

  const hasCopy = (instance: Instance, key: string): boolean =>
    existsSync(join(instance.dir, key));
  const objectOf = (key: string): string | null => {
    const file = join(filesDir, 'storage', key);
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  };
  const states = async (): Promise<string[]> => {
    const rows: { state: string }[] = await db.query(
      `SELECT storage_status AS "state" FROM transformations ORDER BY 1`,
    );
    return rows.map(({ state }) => state);
  };
  const cleanupJobs = async (): Promise<string[]> => {
    const rows: { key: string }[] = await db.query(
      `SELECT object_key AS "key" FROM storage_cleanup_jobs
       WHERE status = 'queued' AND reason = 'orphan_upload'`,
    );
    return rows.map(({ key }) => key);
  };

  describe('each with its own folder', () => {
    it('each saves its own files, exactly once, also at the same time', async () => {
      const ofOne = [await convertOn(one), await convertOn(one)];
      const ofTwo = [await convertOn(two), await convertOn(two)];

      expect(
        await Promise.all([one.worker.runOnce(), two.worker.runOnce()]),
      ).toEqual([
        ['available', 'available'],
        ['available', 'available'],
      ]);
      // Nothing is left for a second run.
      expect(await one.worker.runOnce()).toEqual([]);
      expect(await two.worker.runOnce()).toEqual([]);

      const keys = [...ofOne, ...ofTwo];
      expect([...storage.writes].sort()).toEqual([...keys].sort());
      expect(keys.map(objectOf)).toEqual(keys.map(() => CONTENT));
      expect(await states()).toEqual(keys.map(() => 'available'));
      for (const { dir } of [one, two]) {
        expect(readdirSync(join(dir, 'transformations'))).toEqual([]);
      }
      expect(await cleanupJobs()).toEqual([]);
    });

    it("does not touch another instance's row, whatever happens to its own", async () => {
      const key = await convertOn(two);

      expect(await one.worker.runOnce()).toEqual([]);

      expect(storage.writes).toEqual([]);
      expect(await states()).toEqual(['pending']);
      expect(hasCopy(two, key)).toBe(true);

      expect(await two.worker.runOnce()).toEqual(['available']);
      expect(objectOf(key)).toBe(CONTENT);
    });

    it('any instance gives up on a too old row; its owner then deletes the copy', async () => {
      const key = await convertOn(two, PENDING_MAX_AGE_MS + 1000);
      const young = await convertOn(two, PENDING_MAX_AGE_MS - 60_000);

      expect(await one.worker.runOnce()).toEqual(['error']);

      expect(await states()).toEqual(['pending', 'error']);
      // An earlier try may have written the object.
      expect(await cleanupJobs()).toEqual([key]);

      makeCopyOld(two, key);
      expect(await two.worker.runOnce()).toEqual(['available']);
      expect(hasCopy(two, key)).toBe(false);
      expect(storage.writes).toEqual([young]);
    });

    it('the owner saves an old row in a last try, or gives up and deletes the copy', async () => {
      const saved = await convertOn(one, PENDING_MAX_AGE_MS + 1000);
      expect(await one.worker.runOnce()).toEqual(['available']);
      expect(objectOf(saved)).toBe(CONTENT);

      const failed = await convertOn(one, PENDING_MAX_AGE_MS + 1000);
      storage.answer = 'unavailable';
      expect(await one.worker.runOnce()).toEqual(['retry', 'error']);
      expect(hasCopy(one, failed)).toBe(false);
    });

    it('two instances give up on each old row once', async () => {
      for (let i = 0; i < 20; i += 1) {
        await insertPending(
          generateSavedResultKey(),
          PENDING_MAX_AGE_MS + 1000,
        );
      }

      const outcomes = await Promise.all([
        one.worker.runOnce(),
        two.worker.runOnce(),
      ]);

      expect(outcomes.flat()).toHaveLength(20);
      expect(new Set(await states())).toEqual(new Set(['error']));
      expect(await cleanupJobs()).toHaveLength(20);
    });

    it('a row given up during its upload stays error, and the object is cleaned up', async () => {
      const key = await convertOn(two, PENDING_MAX_AGE_MS + 1000);
      const { started, release } = storage.hold();
      const saving = two.worker.runOnce();
      await started;

      expect(await one.worker.runOnce()).toEqual(['error']);
      // The cleanup worker is done with the key before the object exists.
      await db.query(`UPDATE storage_cleanup_jobs SET status = 'succeeded'`);
      release();

      expect(await saving).toEqual(['skipped']);
      expect(await states()).toEqual(['error']);
      expect(objectOf(key)).toBe(CONTENT);
      expect(await cleanupJobs()).toEqual([key]);
      expect(hasCopy(two, key)).toBe(false);
    });
  });

  describe('two processes with the same folder', () => {
    let twin: Instance;

    beforeEach(async () => {
      twin = await createInstance(one.dir);
    });

    it('a file is not written by the second one while the first writes it', async () => {
      const key = await convertOn(one);
      const { started, release } = storage.hold();
      const saving = one.worker.runOnce();
      await started;

      expect(await twin.worker.runOnce()).toEqual(['skipped']);
      expect(hasCopy(one, key)).toBe(true);
      release();

      expect(await saving).toEqual(['available']);
      expect(await twin.worker.runOnce()).toEqual([]);
      expect(storage.writes).toEqual([key]);
      expect(objectOf(key)).toBe(CONTENT);
      expect(await states()).toEqual(['available']);
      expect(await cleanupJobs()).toEqual([]);
    });

    it('every file is saved exactly once when both run together', async () => {
      const keys: string[] = [];
      for (let i = 0; i < 10; i += 1) {
        keys.push(await convertOn(one));
      }

      while ((await states()).includes('pending')) {
        await Promise.all([one.worker.runOnce(), twin.worker.runOnce()]);
      }

      expect([...storage.writes].sort()).toEqual([...keys].sort());
      expect(keys.map(objectOf)).toEqual(keys.map(() => CONTENT));
      expect(await cleanupJobs()).toEqual([]);
    });
  });

  describe('copies without a pending row', () => {
    it('keeps a copy whose row is not committed yet, and saves it afterwards', async () => {
      const key = await putCopy(one);
      const transaction = db.createQueryRunner();
      await transaction.startTransaction();
      try {
        await insertPending(key, 0, transaction as unknown as DataSource);

        expect(await one.worker.runOnce()).toEqual([]);
        expect(hasCopy(one, key)).toBe(true);
        expect(await cleanupJobs()).toEqual([]);

        await transaction.commitTransaction();
      } finally {
        await transaction.release();
      }
      expect(await one.worker.runOnce()).toEqual(['available']);
      expect(objectOf(key)).toBe(CONTENT);
    });

    it('deletes the old copy of a deleted row, and an object written for it', async () => {
      const key = await convertOn(one);
      // The object was written, but the crash came before the row changed.
      await storage.write(key, Buffer.from(CONTENT));
      await db.query('DELETE FROM transformations');
      makeCopyOld(one, key);

      expect(await one.worker.runOnce()).toEqual([]);

      expect(hasCopy(one, key)).toBe(false);
      expect(await cleanupJobs()).toEqual([key]);
    });

    it('deletes a copy left after a save, but not the saved object', async () => {
      const key = await convertOn(one);
      jest
        .spyOn(one.area, 'delete')
        .mockResolvedValueOnce({ status: 'unavailable' });
      expect(await one.worker.runOnce()).toEqual(['available']);
      expect(hasCopy(one, key)).toBe(true);

      expect(await one.worker.runOnce()).toEqual([]);

      expect(hasCopy(one, key)).toBe(false);
      expect(await cleanupJobs()).toEqual([]);
      expect(objectOf(key)).toBe(CONTENT);
    });

    it('never touches files with another name', async () => {
      const folder = join(one.dir, 'transformations');
      const files = ['.DS_Store', 'copy.tmp'];
      for (const file of files) {
        writeFileSync(join(folder, file), 'x');
        utimesSync(join(folder, file), 0, 0);
      }

      expect(await one.worker.runOnce()).toEqual([]);

      expect(readdirSync(folder).sort()).toEqual(files);
    });
  });

  it('a cut-off copy never becomes available, and does not stop the others', async () => {
    const cut = await convertOn(one);
    truncateSync(join(one.dir, cut), 5);
    const whole = await convertOn(one);

    expect((await one.worker.runOnce()).sort()).toEqual(['available', 'retry']);

    expect(await states()).toEqual(['pending', 'available']);
    expect(objectOf(cut)).toBeNull();
    expect(objectOf(whole)).toBe(CONTENT);
  });

  it('a lost database connection during the upload keeps the row and the copy', async () => {
    const key = await convertOn(one);
    const { started, release } = storage.hold();
    const saving = one.worker.runOnce();
    await started;
    await db.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND state = 'idle in transaction'`,
    );
    release();

    await expect(saving).rejects.toThrow();
    expect(await states()).toEqual(['pending']);
    expect(hasCopy(one, key)).toBe(true);

    // The claim ended with the connection.
    expect(await one.worker.runOnce()).toEqual(['available']);
    expect(objectOf(key)).toBe(CONTENT);
  });
});
