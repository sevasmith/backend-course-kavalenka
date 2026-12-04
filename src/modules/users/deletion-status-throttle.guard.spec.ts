import { ExecutionContext, HttpException, HttpStatus } from '@nestjs/common';
import { ThrottlerStorageService } from '@nestjs/throttler';

import { ConfigService } from '@/core/config/config.service';
import type { DeletionAuditLogger } from './deletion-audit';
import {
  DELETION_STATUS_THROTTLER,
  DeletionStatusThrottleGuard,
} from './deletion-status-throttle.guard';

describe('DeletionStatusThrottleGuard', () => {
  const IP_A = '203.0.113.7';
  const IP_B = '198.51.100.4';
  const RECEIPT = 'a'.repeat(32);

  const settings: Record<string, number> = {
    THROTTLE_DELETION_STATUS_TTL: 60000,
    THROTTLE_DELETION_STATUS_LIMIT: 60,
  };

  // The real in-memory storage: the test checks the actual counting.
  let storage: ThrottlerStorageService;
  let guard: DeletionStatusThrottleGuard;
  let record: jest.Mock;

  /** A request from `ip`; the receipt header and no user (Self branch). */
  const contextFor = (ip: string, userId = 'u1'): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          ip,
          params: { userId },
          headers: { 'deletion-receipt': RECEIPT },
        }),
      }),
      getClass: () => ({ name: 'UsersController' }),
      getHandler: () => ({ name: 'findDeletionStatus' }),
    }) as unknown as ExecutionContext;

  const exhaust = async (ip: string) => {
    for (let i = 0; i < 60; i++) {
      await guard.canActivate(contextFor(ip));
    }
  };

  beforeEach(() => {
    jest.useFakeTimers();
    storage = new ThrottlerStorageService();
    record = jest.fn();
    guard = new DeletionStatusThrottleGuard(
      storage,
      { get: (key: string) => settings[key] } as unknown as ConfigService,
      { record } as unknown as DeletionAuditLogger,
    );
  });

  afterEach(() => {
    storage.onApplicationShutdown();
    jest.useRealTimers();
  });

  it('allows 60 requests a minute per IP, then answers 429 rate_limit_exceeded', async () => {
    await exhaust(IP_A);

    const error: unknown = await guard
      .canActivate(contextFor(IP_A))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(
      HttpStatus.TOO_MANY_REQUESTS,
    );
    expect((error as HttpException).getResponse()).toMatchObject({
      code: 'rate_limit_exceeded',
      details: { retryAfterSeconds: 60 },
    });
  });

  it('keys on the IP only, so changing the userId does not reset it', async () => {
    const increment = jest.spyOn(storage, 'increment');
    await guard.canActivate(contextFor(IP_A, 'u1'));
    await guard.canActivate(contextFor(IP_A, 'u2'));

    expect(increment).toHaveBeenNthCalledWith(
      2,
      `${DELETION_STATUS_THROTTLER}:${IP_A}`,
      60000,
      60,
      60000,
      DELETION_STATUS_THROTTLER,
    );
    expect(increment.mock.calls[0][0]).toBe(increment.mock.calls[1][0]);
  });

  it('counts each IP separately', async () => {
    await exhaust(IP_A);

    await expect(guard.canActivate(contextFor(IP_B))).resolves.toBe(true);
  });

  it('allows requests again after the window', async () => {
    await exhaust(IP_A);
    await guard.canActivate(contextFor(IP_A)).catch(() => undefined);

    jest.advanceTimersByTime(60000 + 1000);

    await expect(guard.canActivate(contextFor(IP_A))).resolves.toBe(true);
  });

  it('audits rate_limited with a fixed code, never the IP or the receipt', async () => {
    await exhaust(IP_A);
    expect(record).not.toHaveBeenCalled();
    await guard.canActivate(contextFor(IP_A)).catch(() => undefined);

    expect(record).toHaveBeenCalledWith('rate_limited', {
      code: 'status_limit',
    });
    const logged = JSON.stringify(record.mock.calls);
    expect(logged).not.toContain(IP_A);
    expect(logged).not.toContain(RECEIPT);
  });
});
