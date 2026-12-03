import {
  ExecutionContext,
  HttpException,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerStorage } from '@nestjs/throttler';

import { ConfigService } from '@/core/config/config.service';
import {
  USERS_WRITE_OPERATION_KEY,
  UsersWriteAuditLogger,
} from './users-write-audit';
import {
  USERS_WRITE_THROTTLER,
  UsersWriteThrottleGuard,
} from './users-write-throttle.guard';

describe('UsersWriteThrottleGuard', () => {
  const ALICE = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
  const BOB = '1c7a4d2f-8e3b-4d6c-af90-2b3c4d5e6f70';

  const settings: Record<string, number> = {
    THROTTLE_USERS_WRITE_TTL: 3600000,
    THROTTLE_USERS_WRITE_LIMIT: 30,
  };

  let increment: jest.Mock;
  let guard: UsersWriteThrottleGuard;
  let record: jest.Mock;

  function update() {}
  Reflect.defineMetadata(USERS_WRITE_OPERATION_KEY, 'profile_update', update);

  const contextFor = (
    user: { id: string } | undefined,
    userId: string,
  ): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ user, params: { userId } }),
        getResponse: () => ({ elapsedTime: 2.4 }),
      }),
      getClass: () => ({ name: 'UsersController' }),
      getHandler: () => update,
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    increment = jest
      .fn()
      .mockResolvedValue({ isBlocked: false, timeToBlockExpire: 0 });
    record = jest.fn();
    guard = new UsersWriteThrottleGuard(
      { increment } as unknown as ThrottlerStorage,
      { get: (key: string) => settings[key] } as unknown as ConfigService,
      new Reflector(),
      { record } as unknown as UsersWriteAuditLogger,
    );
  });

  it('counts a change per actor, 30 an hour', async () => {
    await expect(
      guard.canActivate(contextFor({ id: ALICE }, ALICE)),
    ).resolves.toBe(true);

    expect(increment).toHaveBeenCalledWith(
      `${USERS_WRITE_THROTTLER}:${ALICE}`,
      3600000,
      30,
      3600000,
      USERS_WRITE_THROTTLER,
    );
  });

  it('keys the counter by the actor, not the target', async () => {
    // An admin editing two users spends one budget.
    await guard.canActivate(contextFor({ id: ALICE }, ALICE));
    await guard.canActivate(contextFor({ id: ALICE }, BOB));

    const keys = increment.mock.calls.map((call: unknown[]) => call[0]);
    expect(keys).toEqual([
      `${USERS_WRITE_THROTTLER}:${ALICE}`,
      `${USERS_WRITE_THROTTLER}:${ALICE}`,
    ]);
  });

  it('answers 429 rate_limit_exceeded once the limit is used up', async () => {
    increment.mockResolvedValue({ isBlocked: true, timeToBlockExpire: 1800 });

    const error: unknown = await guard
      .canActivate(contextFor({ id: ALICE }, ALICE))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(
      HttpStatus.TOO_MANY_REQUESTS,
    );
    expect((error as HttpException).getResponse()).toMatchObject({
      code: 'rate_limit_exceeded',
      details: { retryAfterSeconds: 1800 },
    });
  });

  it('audits a 429 as users.write, without the target', async () => {
    increment.mockResolvedValue({ isBlocked: true, timeToBlockExpire: 1 });

    await guard
      .canActivate(contextFor({ id: ALICE }, BOB))
      .catch(() => undefined);

    expect(record).toHaveBeenCalledWith({
      operation: 'profile_update',
      actorUserId: ALICE,
      result: 429,
      reason: 'rate_limited',
      durationMs: 2,
    });
  });

  it('audits nothing while under the limit', async () => {
    await guard.canActivate(contextFor({ id: ALICE }, ALICE));

    expect(record).not.toHaveBeenCalled();
  });

  it('refuses without an authenticated user and counts nothing', async () => {
    await expect(
      guard.canActivate(contextFor(undefined, ALICE)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(increment).not.toHaveBeenCalled();
  });
});
