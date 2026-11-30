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
  USERS_READ_OPERATION_KEY,
  UsersReadAuditLogger,
} from './users-read-audit';
import {
  USERS_READ_THROTTLER,
  UsersReadThrottleGuard,
} from './users-read-throttle.guard';

describe('UsersReadThrottleGuard', () => {
  const ALICE = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
  const BOB = '1c7a4d2f-8e3b-4d6c-af90-2b3c4d5e6f70';

  const settings: Record<string, number> = {
    THROTTLE_USERS_READ_TTL: 60000,
    THROTTLE_USERS_READ_SELF_LIMIT: 120,
    THROTTLE_USERS_READ_FOREIGN_LIMIT: 60,
  };

  let increment: jest.Mock;
  let guard: UsersReadThrottleGuard;
  let record: jest.Mock;

  function findOne() {}
  Reflect.defineMetadata(USERS_READ_OPERATION_KEY, 'profile', findOne);

  const contextFor = (
    user: { id: string } | undefined,
    userId: string,
  ): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ user, params: { userId } }),
        getResponse: () => ({ elapsedTime: 4.6 }),
      }),
      getClass: () => ({ name: 'UsersController' }),
      getHandler: () => findOne,
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    increment = jest
      .fn()
      .mockResolvedValue({ isBlocked: false, timeToBlockExpire: 0 });
    record = jest.fn();
    guard = new UsersReadThrottleGuard(
      { increment } as unknown as ThrottlerStorage,
      { get: (key: string) => settings[key] } as unknown as ConfigService,
      new Reflector(),
      { record } as unknown as UsersReadAuditLogger,
    );
  });

  it('counts own reads per actor under the self limit', async () => {
    await expect(
      guard.canActivate(contextFor({ id: ALICE }, ALICE)),
    ).resolves.toBe(true);

    expect(increment).toHaveBeenCalledWith(
      `${USERS_READ_THROTTLER}:self:${ALICE}`,
      60000,
      120,
      60000,
      USERS_READ_THROTTLER,
    );
  });

  it('counts reads of someone else under the foreign limit', async () => {
    await guard.canActivate(contextFor({ id: ALICE }, BOB));

    expect(increment).toHaveBeenCalledWith(
      `${USERS_READ_THROTTLER}:foreign:${ALICE}`,
      60000,
      60,
      60000,
      USERS_READ_THROTTLER,
    );
  });

  it('keys the counter by the actor, not the target', async () => {
    // Two different targets share Alice's one foreign counter.
    await guard.canActivate(contextFor({ id: ALICE }, BOB));
    await guard.canActivate(contextFor({ id: ALICE }, 'some-other-id'));

    const keys = increment.mock.calls.map((call: unknown[]) => call[0]);
    expect(keys).toEqual([
      `${USERS_READ_THROTTLER}:foreign:${ALICE}`,
      `${USERS_READ_THROTTLER}:foreign:${ALICE}`,
    ]);
  });

  it('answers 429 rate_limit_exceeded once the limit is used up', async () => {
    increment.mockResolvedValue({ isBlocked: true, timeToBlockExpire: 42 });

    const error: unknown = await guard
      .canActivate(contextFor({ id: ALICE }, BOB))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(
      HttpStatus.TOO_MANY_REQUESTS,
    );
    expect((error as HttpException).getResponse()).toMatchObject({
      code: 'rate_limit_exceeded',
      details: { retryAfterSeconds: 42 },
    });
  });

  it('audits a 429 with the scope and duration, but no target', async () => {
    increment.mockResolvedValue({ isBlocked: true, timeToBlockExpire: 1 });

    await guard
      .canActivate(contextFor({ id: ALICE }, BOB))
      .catch(() => undefined);

    // Not admitted yet (the ownership check comes later): no targetUserId.
    expect(record).toHaveBeenCalledWith({
      operation: 'profile',
      scope: 'foreign',
      actorUserId: ALICE,
      result: 429,
      durationMs: 5,
    });
  });

  it('audits nothing while under the limit', async () => {
    await guard.canActivate(contextFor({ id: ALICE }, BOB));

    expect(record).not.toHaveBeenCalled();
  });

  it('refuses without an authenticated user and counts nothing', async () => {
    await expect(
      guard.canActivate(contextFor(undefined, ALICE)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(increment).not.toHaveBeenCalled();
  });
});
