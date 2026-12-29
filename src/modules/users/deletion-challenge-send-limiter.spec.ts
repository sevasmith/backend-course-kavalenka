import { HttpException, HttpStatus } from '@nestjs/common';
import { ThrottlerStorageService } from '@nestjs/throttler';

import { ConfigService } from '@/core/config/config.service';
import type { DeletionAuditLogger } from './deletion-audit';
import { DeletionChallengeSendLimiter } from './deletion-challenge-send-limiter';

describe('DeletionChallengeSendLimiter', () => {
  const ALICE = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
  const BOB = '1c7a4d2f-8e3b-4d6c-af90-2b3c4d5e6f70';

  const settings: Record<string, number> = {
    THROTTLE_DELETION_CHALLENGE_TTL: 3600000,
    THROTTLE_DELETION_CHALLENGE_LIMIT: 5,
  };

  // The real in-memory storage: the test checks the actual counting.
  let storage: ThrottlerStorageService;
  let limiter: DeletionChallengeSendLimiter;
  let record: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    storage = new ThrottlerStorageService();
    record = jest.fn();
    limiter = new DeletionChallengeSendLimiter(
      storage,
      { get: (key: string) => settings[key] } as unknown as ConfigService,
      { record } as unknown as DeletionAuditLogger,
    );
  });

  afterEach(() => {
    storage.onApplicationShutdown();
    jest.useRealTimers();
  });

  it('allows 5 emails an hour, then answers 429 rate_limit_exceeded with the wait', async () => {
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
    // The event and a fixed code only: never the user id.
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith('rate_limited', { code: 'send_limit' });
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
