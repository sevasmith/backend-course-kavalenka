import {
  ExecutionContext,
  HttpException,
  HttpStatus,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';

import { ConfigService } from '@/core/config/config.service';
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
  let warn: jest.SpyInstance;

  const contextFor = (
    user: { id: string } | undefined,
    userId: string,
  ): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ user, params: { userId } }),
      }),
      getClass: () => ({ name: 'UsersController' }),
      getHandler: () => ({ name: 'findOne' }),
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    increment = jest
      .fn()
      .mockResolvedValue({ isBlocked: false, timeToBlockExpire: 0 });
    guard = new UsersReadThrottleGuard(
      { increment } as unknown as ThrottlerStorage,
      { get: (key: string) => settings[key] } as unknown as ConfigService,
    );
    warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });

  afterEach(() => warn.mockRestore());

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

  it('logs the route, scope and limit, not who called', async () => {
    increment.mockResolvedValue({ isBlocked: true, timeToBlockExpire: 1 });

    await guard
      .canActivate(contextFor({ id: ALICE }, ALICE))
      .catch(() => undefined);

    expect(warn).toHaveBeenCalledWith(
      'Rate limit exceeded, route=UsersController.findOne, scope=self, limit=120/60000ms',
    );
  });

  it('refuses without an authenticated user and counts nothing', async () => {
    await expect(
      guard.canActivate(contextFor(undefined, ALICE)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(increment).not.toHaveBeenCalled();
  });
});
