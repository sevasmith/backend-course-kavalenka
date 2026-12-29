import { Logger } from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';
import {
  DATABASE_RETRY_AFTER_MS,
  PostgresThrottlerStorage,
} from './postgres-throttler.storage';
import type { RateLimitDatabase } from './rate-limit-database';
import { RateLimitKeyHasher } from './rate-limit-key-hasher';

/**
 * Which counter is used, with a fake database. The counting itself is SQL and
 * is tested in `test/rate-limits.e2e-spec.ts`.
 */
describe('PostgresThrottlerStorage', () => {
  const shared = {
    totalHits: 41,
    timeToExpire: 9,
    isBlocked: false,
    timeToBlockExpire: 0,
  };
  const down = () =>
    Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), {
      code: 'ECONNREFUSED',
    });

  let query: jest.Mock<Promise<unknown[]>, [string, unknown[]]>;
  let storage: PostgresThrottlerStorage;
  let errorLog: jest.SpyInstance;
  let infoLog: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    query = jest
      .fn<Promise<unknown[]>, [string, unknown[]]>()
      .mockResolvedValue([shared]);
    errorLog = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    infoLog = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    storage = new PostgresThrottlerStorage(
      { query } as unknown as RateLimitDatabase,
      new RateLimitKeyHasher({
        get: () => 'k'.repeat(32),
      } as unknown as ConfigService),
    );
  });

  afterEach(() => {
    storage.onApplicationShutdown();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const hit = (key = 'deletion_status:203.0.113.7', name = 'deletion_status') =>
    storage.increment(key, 60_000, 2, 30_000, name);

  it('returns what the database counted, with one query per hit', async () => {
    await expect(hit()).resolves.toEqual(shared);

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1].slice(1)).toEqual([60_000, 2, 30_000]);
  });

  it('sends a hash, not the IP inside the key', async () => {
    await hit();

    expect(query.mock.calls[0][1][0]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(query.mock.calls)).not.toContain('203.0.113.7');
  });

  it('counts the same key separately for each throttler name', async () => {
    await hit('key', 'one');
    await hit('key', 'two');

    expect(query.mock.calls[0][1][0]).not.toBe(query.mock.calls[1][1][0]);
  });

  it('keeps limiting in memory while the database is down', async () => {
    query.mockImplementation(() => Promise.reject(down()));

    await expect(hit()).resolves.toMatchObject({ totalHits: 1 });
    await expect(hit()).resolves.toMatchObject({ isBlocked: false });
    await expect(hit()).resolves.toMatchObject({
      isBlocked: true,
      timeToBlockExpire: 30,
    });
  });

  it('does not make every request wait for a database that is down', async () => {
    query.mockImplementation(() => Promise.reject(down()));

    for (let i = 0; i < 10; i++) await hit();
    expect(query).toHaveBeenCalledTimes(1);

    // The retry is one request, even when several come together.
    jest.advanceTimersByTime(DATABASE_RETRY_AFTER_MS);
    await Promise.all([hit(), hit(), hit()]);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('logs one outage once, by its code only', async () => {
    query.mockImplementation(() => Promise.reject(down()));

    await Promise.all([hit(), hit(), hit()]);
    for (let i = 0; i < 3; i++) {
      jest.advanceTimersByTime(DATABASE_RETRY_AFTER_MS);
      await hit();
    }

    expect(errorLog.mock.calls).toEqual([
      [
        'Shared rate limits unavailable, counting in memory, error=ECONNREFUSED',
      ],
    ]);
  });

  it('returns to the shared counters when the database is back', async () => {
    query.mockRejectedValueOnce(down());
    await hit();

    // Not yet: the pause is not over.
    await expect(hit()).resolves.toMatchObject({ totalHits: 2 });

    jest.advanceTimersByTime(DATABASE_RETRY_AFTER_MS);
    await expect(hit()).resolves.toEqual(shared);
    await expect(hit()).resolves.toEqual(shared);
    expect(infoLog.mock.calls).toEqual([
      ['Shared rate limits available again'],
    ]);
  });

  it('is not ended by a query that began before the outage', async () => {
    let finishEarly: (rows: unknown[]) => void = () => undefined;
    query.mockReturnValueOnce(
      new Promise((resolve) => (finishEarly = resolve)),
    );
    query.mockRejectedValueOnce(down());

    const early = hit();
    await hit();
    finishEarly([shared]);
    await expect(early).resolves.toEqual(shared);

    await expect(hit()).resolves.toMatchObject({ totalHits: 2 });
    expect(infoLog).not.toHaveBeenCalled();
  });

  it('leaves no timers behind on shutdown', async () => {
    query.mockImplementation(() => Promise.reject(down()));
    await hit();
    expect(jest.getTimerCount()).toBeGreaterThan(0);

    storage.onApplicationShutdown();

    expect(jest.getTimerCount()).toBe(0);
  });
});
