import { HttpException, HttpStatus } from '@nestjs/common';
import type { DataSource } from 'typeorm';

import {
  LOGIN_FAILURE_LIMIT,
  LOGIN_FAILURE_WINDOW_MS,
  LOGIN_FAILURES_EXCEEDED_MESSAGE,
  LoginAttemptLimiter,
  LoginAttemptSlot,
} from '../src/modules/auth/login-attempt-limiter';
import { createCounterInstance, passTime } from './rate-limit-counters';
import { createTestDatabase, dropTestDatabase } from './test-database';

const DB_NAME = 'e2e_login_attempt_limiter';

/** The rules of the failed-login limit, counted by PostgreSQL. */
describe('LoginAttemptLimiter (e2e)', () => {
  const email = 'user@example.com';
  const ip = '203.0.113.7';

  let db: DataSource;
  // Two instances of the API: each has its own connections.
  const first = createCounterInstance(DB_NAME);
  const second = createCounterInstance(DB_NAME);
  const limiter = new LoginAttemptLimiter(first.database, first.keys);
  const otherInstance = new LoginAttemptLimiter(second.database, second.keys);

  beforeAll(async () => {
    db = await createTestDatabase(DB_NAME);
  });

  afterAll(async () => {
    await first.database.onApplicationShutdown();
    await second.database.onApplicationShutdown();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
  });

  beforeEach(() => db.query('DELETE FROM rate_limit_counters'));

  /** Reserves `count` slots and leaves them counted as failures. */
  const fail = async (count: number) => {
    for (let i = 0; i < count; i++) await limiter.reserve(email, ip);
  };

  const expect429 = async (from = limiter) => {
    const error: unknown = await from
      .reserve(email, ip)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(
      HttpStatus.TOO_MANY_REQUESTS,
    );
    return (error as HttpException).getResponse() as {
      details: { retryAfterSeconds: number };
    };
  };

  it('allows 5 failures, then refuses the 6th attempt', async () => {
    await fail(LOGIN_FAILURE_LIMIT);

    await expect429();
  });

  it('counts each email and IP pair on its own', async () => {
    await fail(LOGIN_FAILURE_LIMIT);

    await expect(limiter.reserve('other@example.com', ip)).resolves.toEqual(
      expect.any(Object),
    );
    await expect(limiter.reserve(email, '198.51.100.1')).resolves.toEqual(
      expect.any(Object),
    );
  });

  it('forgets failures older than 15 minutes', async () => {
    await fail(LOGIN_FAILURE_LIMIT);

    await passTime(db, LOGIN_FAILURE_WINDOW_MS + 1);

    await fail(1);
  });

  it('uses a sliding window, not a fixed one', async () => {
    await fail(1);
    await passTime(db, 10 * 60 * 1000);
    await fail(LOGIN_FAILURE_LIMIT - 1);

    // 14 minutes after the first failure: all 5 still count.
    await passTime(db, 4 * 60 * 1000);
    await expect429();

    // The first failure has left the window: one more attempt is allowed.
    await passTime(db, 60 * 1000 + 1);
    await fail(1);
    await expect429();
  });

  it('clears the pair after a successful login', async () => {
    await fail(LOGIN_FAILURE_LIMIT - 1);
    const slot = await limiter.reserve(email, ip);

    await limiter.reset(slot);

    await fail(LOGIN_FAILURE_LIMIT);
    await expect429();
  });

  it('gives back only the released slot', async () => {
    await fail(LOGIN_FAILURE_LIMIT - 1);
    const slot = await limiter.reserve(email, ip);

    await limiter.release(slot);

    await fail(1);
    await expect429();
  });

  it('releases the right slot, not the newest one', async () => {
    const slot = await limiter.reserve(email, ip);
    await passTime(db, 60_000);
    await fail(LOGIN_FAILURE_LIMIT - 1);
    // `passTime` moved the stored slot, so its name moves too.
    const [{ expiresAt }] = await db.query<LoginAttemptSlot[]>(
      'SELECT hits[1]::text AS "expiresAt" FROM rate_limit_counters',
    );

    await limiter.release({ key: slot.key, expiresAt });
    await fail(1);

    // All five are new now: the oldest one leaves in the full 15 minutes.
    const { details } = await expect429();
    expect(details.retryAfterSeconds).toBeGreaterThan(
      LOGIN_FAILURE_WINDOW_MS / 1000 - 30,
    );
  });

  it('releases nothing when the pair was cleared in between', async () => {
    const slot = await limiter.reserve(email, ip);
    await limiter.reset(slot);
    await fail(LOGIN_FAILURE_LIMIT);

    await limiter.release(slot);

    await expect429();
  });

  it('does not count a refused attempt as a failure', async () => {
    await fail(LOGIN_FAILURE_LIMIT);
    await passTime(db, 60_000);
    await expect429();
    await expect429();

    // Still only 5 failures: once they expire, the pair is free again.
    await passTime(db, LOGIN_FAILURE_WINDOW_MS - 60_000 + 1);
    await fail(LOGIN_FAILURE_LIMIT);
    await expect429();
  });

  it('names the code and when the oldest failure leaves the window', async () => {
    await fail(LOGIN_FAILURE_LIMIT);
    await passTime(db, 60_000);

    const body = await expect429();
    expect(body).toEqual({
      code: 'rate_limit_exceeded',
      message: LOGIN_FAILURES_EXCEEDED_MESSAGE,
      details: { retryAfterSeconds: expect.any(Number) as number },
    });
    const expected = LOGIN_FAILURE_WINDOW_MS / 1000 - 60;
    expect(body.details.retryAfterSeconds).toBeLessThanOrEqual(expected);
    // The clock of the database keeps running: allow a slow test.
    expect(body.details.retryAfterSeconds).toBeGreaterThan(expected - 10);
  });

  it('shares the limit between instances', async () => {
    await fail(LOGIN_FAILURE_LIMIT);

    await expect429(otherInstance);
  });

  it('lets exactly 5 of many parallel attempts through', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) =>
        (i % 2 ? limiter : otherInstance).reserve(email, ip),
      ),
    );

    const refused = results.filter((r) => r.status === 'rejected');
    expect(refused).toHaveLength(30 - LOGIN_FAILURE_LIMIT);
    for (const { reason } of refused) {
      expect(reason).toBeInstanceOf(HttpException);
    }
  });

  it('gives every released slot back when releases run in parallel', async () => {
    const slots = await Promise.all(
      Array.from({ length: LOGIN_FAILURE_LIMIT }, () =>
        limiter.reserve(email, ip),
      ),
    );

    await Promise.all(slots.map((slot) => otherInstance.release(slot)));

    await fail(LOGIN_FAILURE_LIMIT);
    await expect429();
  });

  it('stores neither the email nor the IP', async () => {
    await fail(1);

    const rows = await db.query<{ key: string }[]>(
      'SELECT key FROM rate_limit_counters',
    );
    expect(rows).toEqual([
      { key: expect.stringMatching(/^[0-9a-f]{64}$/) as string },
    ]);
  });
});
