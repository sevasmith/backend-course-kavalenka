import { HttpException, HttpStatus } from '@nestjs/common';
import { ThrottlerStorageService } from '@nestjs/throttler';

import { ConfigService } from '@/core/config/config.service';
import { EmailChangeAuditLogger } from './email-change-audit';
import { EmailChangeSendLimiter } from './email-change-send-limiter';

describe('EmailChangeSendLimiter', () => {
  const ALICE = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
  const BOB = '1c7a4d2f-8e3b-4d6c-af90-2b3c4d5e6f70';

  const settings: Record<string, number> = {
    THROTTLE_EMAIL_CHANGE_TTL: 3600000,
    THROTTLE_EMAIL_CHANGE_LIMIT: 5,
  };

  // The real in-memory storage: the test checks the actual counting.
  let storage: ThrottlerStorageService;
  let limiter: EmailChangeSendLimiter;
  let record: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    storage = new ThrottlerStorageService();
    record = jest.fn();
    limiter = new EmailChangeSendLimiter(
      storage,
      { get: (key: string) => settings[key] } as unknown as ConfigService,
      { record } as unknown as EmailChangeAuditLogger,
    );
  });

  afterEach(() => {
    storage.onApplicationShutdown();
    jest.useRealTimers();
  });

  it('allows 5 emails an hour, then answers 429 with the wait', async () => {
    for (let i = 0; i < 5; i++) {
      await limiter.consume(ALICE);
    }

    const error: unknown = await limiter
      .consume(ALICE)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(
      HttpStatus.TOO_MANY_REQUESTS,
    );
    expect((error as HttpException).getResponse()).toMatchObject({
      code: 'rate_limit_exceeded',
      details: { retryAfterSeconds: 3600 },
    });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith({
      event: 'rate_limited',
      userId: ALICE,
      reason: 'hourly_limit',
      retryAfterSeconds: 3600,
    });
  });

  it('counts each user separately', async () => {
    for (let i = 0; i < 5; i++) {
      await limiter.consume(ALICE);
    }

    await expect(limiter.consume(BOB)).resolves.toBeUndefined();
  });

  it('allows emails again after the window', async () => {
    for (let i = 0; i < 6; i++) {
      await limiter.consume(ALICE).catch(() => undefined);
    }

    jest.advanceTimersByTime(3600000 + 1000);

    await expect(limiter.consume(ALICE)).resolves.toBeUndefined();
  });
});
