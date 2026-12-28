import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { runInTransaction } from 'typeorm-transactional';

import {
  DATABASE_RETRY_AFTER_MS,
  PostgresThrottlerStorage,
} from '../src/core/throttler/postgres-throttler.storage';
import {
  RATE_LIMIT_CLEANUP_BATCH_SIZE,
  RateLimitCleanupWorker,
} from '../src/core/throttler/rate-limit-cleanup.worker';
import { RATE_LIMIT_APPLICATION_NAME } from '../src/core/throttler/rate-limit-database';
import { createTestApp } from './create-test-app';
import { createCounterInstance, passTime } from './rate-limit-counters';
import {
  createTestDatabase,
  dropTestDatabase,
  startTestDatabase,
  stopTestDatabase,
} from './test-database';

const DB_NAME = 'e2e_rate_limits';

/** The size of the TypeORM pool (the default of `pg`). */
const MAIN_POOL_SIZE = 10;

/** The shared rate-limit counters in PostgreSQL. */
describe('Shared rate limits (e2e)', () => {
  let db: DataSource;
  let app: NestFastifyApplication;
  /** The storage of the running app… */
  let appStorage: ThrottlerStorage;
  /** …and of a second instance of the API. */
  const second = createCounterInstance(DB_NAME);
  const otherInstance = new PostgresThrottlerStorage(
    second.database,
    second.keys,
  );
  let errorLog: jest.SpyInstance;

  beforeAll(async () => {
    db = await createTestDatabase(DB_NAME);
    // `/health` answers 200 only when the default role exists.
    await db.query(`INSERT INTO roles (name) VALUES ('user')`);
    ({ app } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      THROTTLE_GLOBAL_LIMIT: '3',
      THROTTLE_GLOBAL_TTL: '60000',
      THROTTLE_LOGIN_LIMIT: '1000',
    }));
    appStorage = app.get<ThrottlerStorage>(ThrottlerStorage);
  });

  afterAll(async () => {
    await app?.close();
    await second.database.onApplicationShutdown();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
  });

  beforeEach(async () => {
    await db.query('DELETE FROM rate_limit_counters');
    errorLog = jest.spyOn(Logger.prototype, 'error');
  });

  afterEach(() => errorLog.mockRestore());

  const health = () => request(app.getHttpServer()).get('/health');
  const countRows = async () => {
    const [{ count }] = await db.query<{ count: number }[]>(
      'SELECT count(*)::int AS count FROM rate_limit_counters',
    );
    return count;
  };

  describe('counting', () => {
    const TTL = 10_000;
    const LIMIT = 3;
    const BLOCK = 20_000;
    const hit = (storage: ThrottlerStorage) =>
      storage.increment('key', TTL, LIMIT, BLOCK, 'test');

    /**
     * Hits and pauses (ms). In order: a window that slides hit by hit, going
     * over the limit, hits during the block, and the first hits after it.
     */
    const SCENARIO: ('hit' | number)[] = [
      'hit',
      6000,
      ...(['hit', 'hit'] as const),
      // The first hit has expired, the other two still count.
      5000,
      'hit',
      'hit',
      1000,
      'hit',
      // The hits have expired, the block has not.
      15_000,
      'hit',
      4000,
      'hit',
      'hit',
      'hit',
      'hit',
      // Everything has expired.
      60_000,
      'hit',
    ];

    const play = async (
      storage: ThrottlerStorage,
      pause: (ms: number) => unknown,
    ) => {
      const records: object[] = [];
      for (const step of SCENARIO) {
        if (step === 'hit') {
          const record = await hit(storage);
          records.push({
            ...record,
            // Without a block the library reports a meaningless negative time.
            timeToBlockExpire: record.isBlocked ? record.timeToBlockExpire : 0,
          });
        } else {
          await pause(step);
        }
      }
      return records;
    };

    it('follows the rules of the in-memory storage of the library', async () => {
      jest.useFakeTimers();
      let expected: object[];
      try {
        expected = await play(new ThrottlerStorageService(), (ms) =>
          jest.advanceTimersByTime(ms),
        );
      } finally {
        jest.useRealTimers();
      }

      const actual = await play(appStorage, (ms) => passTime(db, ms));

      expect(actual).toEqual(expected);
      // The scenario really reached a block.
      expect(actual).toContainEqual(
        expect.objectContaining({ isBlocked: true, timeToBlockExpire: 20 }),
      );
    });

    it('shares one limit between two instances', async () => {
      await hit(appStorage);
      await hit(otherInstance);
      await hit(appStorage);

      await expect(hit(otherInstance)).resolves.toMatchObject({
        totalHits: 4,
        isBlocked: true,
      });
      await expect(hit(appStorage)).resolves.toMatchObject({
        isBlocked: true,
      });
    });

    it('counts every one of many parallel hits', async () => {
      const hits = 100;

      const records = await Promise.all(
        Array.from({ length: hits }, (_, i) =>
          (i % 2 ? appStorage : otherInstance).increment(
            'parallel',
            60_000,
            1000,
            60_000,
            'test',
          ),
        ),
      );

      const totals = records.map(({ totalHits }) => totalHits);
      expect(totals.sort((a, b) => a - b)).toEqual(
        Array.from({ length: hits }, (_, i) => i + 1),
      );
    });

    it('stores no IP address', async () => {
      await health().expect(200);
      await appStorage.increment('deletion_status:127.0.0.1', 1000, 1, 1, 'x');

      const rows = await db.query<{ key: string }[]>(
        'SELECT key FROM rate_limit_counters',
      );
      expect(rows).toHaveLength(2);
      for (const { key } of rows) expect(key).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe('inside a transaction', () => {
    const hit = (storage: ThrottlerStorage) =>
      storage.increment('email', 60_000, 5, 60_000, 'test');
    /** Joins the transaction like a repository does. */
    const query = (sql: string) => app.get(DataSource).query<unknown>(sql);

    it('keeps the hit when the transaction is rolled back', async () => {
      const rollback = new Error('rollback');

      await expect(
        runInTransaction(async () => {
          await query(`INSERT INTO roles (name) VALUES ('rolled_back')`);
          await hit(appStorage);
          throw rollback;
        }),
      ).rejects.toBe(rollback);

      // The transaction was real…
      await expect(
        db.query(`SELECT 1 FROM roles WHERE name = 'rolled_back'`),
      ).resolves.toEqual([]);
      // …and the hit is still counted.
      await expect(hit(appStorage)).resolves.toMatchObject({ totalHits: 2 });
    });

    it('does not lock the counter until the commit', async () => {
      await runInTransaction(async () => {
        await query('SELECT 1');
        await hit(appStorage);

        // `db` is not part of the transaction: it sees only committed rows,
        // and `NOWAIT` fails on a locked one.
        await expect(
          db.query(
            'SELECT cardinality(hits) AS hits FROM rate_limit_counters FOR UPDATE NOWAIT',
          ),
        ).resolves.toEqual([{ hits: 1 }]);
      });

      expect(errorLog).not.toHaveBeenCalled();
    });

    it('needs no connection from a pool the transactions have used up', async () => {
      let open = 0;
      let allOpen: () => void = () => undefined;
      const poolIsEmpty = new Promise<void>((resolve) => (allOpen = resolve));

      const totals = await Promise.all(
        Array.from({ length: MAIN_POOL_SIZE }, () =>
          runInTransaction(async () => {
            await query('SELECT 1');
            if (++open === MAIN_POOL_SIZE) allOpen();
            await poolIsEmpty;
            return (await hit(appStorage)).totalHits;
          }),
        ),
      );

      // 5 is the limit, and hits in a block are not counted.
      expect(Math.max(...totals)).toBe(6);
      expect(errorLog).not.toHaveBeenCalled();
    });
  });

  describe('cleanup', () => {
    const insert = (key: string, hits: string, end: string, blocked = 'NULL') =>
      db.query<unknown>(
        `INSERT INTO rate_limit_counters (key, hits, window_end, blocked_until)
         VALUES ('${key}', ${hits}, now() ${end}, ${blocked})`,
      );
    const PAST = `ARRAY[now() - interval '1 minute']`;
    const LIVE = `ARRAY[now() - interval '1 minute', now() + interval '1 minute']`;

    it('deletes only counters that no longer limit anything', async () => {
      await insert('old', PAST, `- interval '1 second'`);
      await insert(
        'old-block',
        PAST,
        `- interval '1 second'`,
        `now() - interval '1 second'`,
      );
      await insert('released', `'{}'`, `- interval '1 second'`);
      await insert('live-window', PAST, `+ interval '1 minute'`);
      await insert('live-hit', LIVE, `- interval '1 second'`);
      await insert(
        'live-block',
        PAST,
        `- interval '1 second'`,
        `now() + interval '1 minute'`,
      );

      await expect(app.get(RateLimitCleanupWorker).runOnce()).resolves.toBe(3);

      const rows = await db.query<{ key: string }[]>(
        'SELECT key FROM rate_limit_counters ORDER BY key',
      );
      expect(rows.map(({ key }) => key)).toEqual([
        'live-block',
        'live-hit',
        'live-window',
      ]);
    });

    it('goes on after a full batch', async () => {
      await db.query(
        `INSERT INTO rate_limit_counters (key, hits, window_end)
         SELECT 'old-' || i, '{}', now() - interval '1 second'
         FROM generate_series(1, $1::int) AS i`,
        [RATE_LIMIT_CLEANUP_BATCH_SIZE + 1],
      );

      await app.get(RateLimitCleanupWorker).runOnce();

      expect(await countRows()).toBe(0);
    });

    it('keeps an old counter that a request is using right now', async () => {
      await insert('used', PAST, `- interval '1 second'`);
      const runner = db.createQueryRunner();
      try {
        await runner.startTransaction();
        await runner.query(
          `UPDATE rate_limit_counters SET hits = ${LIVE} WHERE key = 'used'`,
        );

        // Not waited for either: the row is skipped.
        await expect(app.get(RateLimitCleanupWorker).runOnce()).resolves.toBe(
          0,
        );
        await runner.commitTransaction();
      } finally {
        await runner.release();
      }

      expect(await countRows()).toBe(1);
    });
  });

  // After the tests above: it cuts every connection to the database.
  describe('when the database is down', () => {
    afterAll(() => startTestDatabase(DB_NAME));

    it('answers 503 on /health and login, keeps a limit and recovers', async () => {
      const outageLogs = () =>
        (errorLog.mock.calls as unknown[][]).filter(([line]) =>
          String(line).startsWith('Shared rate limits unavailable'),
        );

      await stopTestDatabase(DB_NAME);

      // 503, not 500, and the limit (3) still works, in memory.
      for (let i = 0; i < 3; i++) {
        const res = await health().expect(503);
        expect(res.body).toMatchObject({ code: 'service_unavailable' });
      }
      await health().expect(429);

      // The failed logins can't be counted, so no login is allowed.
      const login = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'user@example.com', password: 'password1' })
        .expect(503);
      expect(login.body).toMatchObject({ code: 'service_unavailable' });
      expect(outageLogs()).toHaveLength(1);

      await startTestDatabase(DB_NAME);
      await new Promise((resolve) =>
        setTimeout(resolve, DATABASE_RETRY_AFTER_MS + 100),
      );

      // The shared counter again: another instance's connection sees the row.
      await health().expect(200);
      expect(await countRows()).toBe(1);
    });
  });

  // The last test: it closes the app.
  it('closes its connections with the app', async () => {
    const connections = async () => {
      const [{ count }] = await db.query<{ count: number }[]>(
        `SELECT count(*)::int AS count FROM pg_stat_activity
         WHERE datname = $1 AND application_name = $2`,
        [DB_NAME, RATE_LIMIT_APPLICATION_NAME],
      );
      return count;
    };
    await second.database.onApplicationShutdown();
    await health();
    expect(await connections()).toBeGreaterThan(0);

    await app.close();

    // PostgreSQL ends a session a moment after the client has left.
    for (let i = 0; i < 20 && (await connections()) > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await connections()).toBe(0);
  });
});
