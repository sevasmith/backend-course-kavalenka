import { HttpException, HttpStatus } from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';
import type { RateLimitDatabase } from '@/core/throttler/rate-limit-database';
import { RateLimitKeyHasher } from '@/core/throttler/rate-limit-key-hasher';
import {
  LOGIN_FAILURES_EXCEEDED_MESSAGE,
  LoginAttemptLimiter,
} from './login-attempt-limiter';

/**
 * What happens around the queries. The rules of the limit itself (5 failures,
 * a sliding window, `reset`, `release`, parallel requests) are counted by
 * PostgreSQL, so they are tested in `test/login-attempt-limiter.e2e-spec.ts`.
 */
describe('LoginAttemptLimiter', () => {
  const email = 'user@example.com';
  const ip = '203.0.113.7';

  let query: jest.Mock<Promise<unknown[]>, [string, unknown[]]>;
  let limiter: LoginAttemptLimiter;

  beforeEach(() => {
    query = jest.fn<Promise<unknown[]>, [string, unknown[]]>();
    limiter = new LoginAttemptLimiter(
      { query } as unknown as RateLimitDatabase,
      new RateLimitKeyHasher({
        get: () => 'k'.repeat(32),
      } as unknown as ConfigService),
    );
  });

  const refusal = async () => {
    const error: unknown = await limiter
      .reserve(email, ip)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(
      HttpStatus.TOO_MANY_REQUESTS,
    );
    return (error as HttpException).getResponse();
  };

  it('returns the reserved slot and sends no email or IP to the database', async () => {
    query.mockResolvedValue([{ expiresAt: '2026-11-21 10:15:00.123456+00' }]);

    const slot = await limiter.reserve(email, ip);

    expect(slot).toEqual({
      key: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      expiresAt: '2026-11-21 10:15:00.123456+00',
    });
    const sent = JSON.stringify(query.mock.calls);
    expect(sent).not.toContain(email);
    expect(sent).not.toContain(ip);
  });

  it('answers 429 with the wait when no slot was free', async () => {
    query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ seconds: 840 }]);

    expect(await refusal()).toEqual({
      code: 'rate_limit_exceeded',
      message: LOGIN_FAILURES_EXCEEDED_MESSAGE,
      details: { retryAfterSeconds: 840 },
    });
  });

  it.each([null, 0])(
    'never tells the client to retry in less than a second (%s)',
    async (seconds) => {
      query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ seconds }]);

      expect(await refusal()).toMatchObject({
        details: { retryAfterSeconds: 1 },
      });
    },
  );

  it('passes a database error on instead of allowing the attempt', async () => {
    const down = new Error('ECONNREFUSED');
    query.mockRejectedValue(down);

    await expect(limiter.reserve(email, ip)).rejects.toBe(down);
  });
});
