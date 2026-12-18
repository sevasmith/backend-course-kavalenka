import {
  ExecutionContext,
  HttpException,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ThrottlerStorageService } from '@nestjs/throttler';

import { ConfigService } from '@/core/config/config.service';
import { ErrorCode } from '@/core/http/api-error';
import { AdminTransformationHistoryController } from './admin-transformation-history.controller';
import { TransformationHistoryThrottleGuard } from './transformation-history-throttle.guard';
import { TransformationHistoryController } from './transformation-history.controller';

/** Stand-ins for the two routes: the guard reads only their names. */
const ROUTES = {
  self: { controller: class SelfHistory {}, handler: function ownHistory() {} },
  admin: {
    controller: class AdminHistory {},
    handler: function userHistory() {},
  },
};

describe('TransformationHistoryThrottleGuard', () => {
  const settings: Record<string, number> = {
    THROTTLE_TRANSFORMATION_HISTORY_TTL: 60000,
    THROTTLE_TRANSFORMATION_HISTORY_LIMIT: 60,
  };

  // The real in-memory storage: the test checks the actual counting.
  let storage: ThrottlerStorageService;
  let guard: TransformationHistoryThrottleGuard;

  /** A request of `userId` to the Self or the Admin route, from `ip`. */
  const contextFor = (
    userId: string | undefined,
    route: 'self' | 'admin' = 'self',
    ip = '203.0.113.7',
  ) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          ip,
          user: userId ? { id: userId } : undefined,
        }),
      }),
      getClass: () => ROUTES[route].controller,
      getHandler: () => ROUTES[route].handler,
    }) as unknown as ExecutionContext;

  const send = async (
    userId: string,
    times: number,
    route: 'self' | 'admin' = 'self',
  ) => {
    for (let i = 0; i < times; i++) {
      await guard.canActivate(contextFor(userId, route));
    }
  };

  const expect429 = async (context: ExecutionContext) => {
    const error = await guard.canActivate(context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(
      HttpStatus.TOO_MANY_REQUESTS,
    );
    expect((error as HttpException).getResponse()).toMatchObject({
      code: ErrorCode.RATE_LIMIT_EXCEEDED,
      details: { retryAfterSeconds: expect.any(Number) as number },
    });
  };

  beforeEach(() => {
    jest.useFakeTimers();
    storage = new ThrottlerStorageService();
    guard = new TransformationHistoryThrottleGuard(storage, {
      get: (key: string) => settings[key],
    } as unknown as ConfigService);
  });

  afterEach(() => {
    storage.onApplicationShutdown();
    jest.useRealTimers();
  });

  it('allows 60 requests per actor, then 429', async () => {
    await send('user-1', 60);
    await expect429(contextFor('user-1'));
  });

  it('counts Self and Admin requests together', async () => {
    await send('admin-1', 30, 'self');
    await send('admin-1', 30, 'admin');
    await expect429(contextFor('admin-1', 'self'));
    await expect429(contextFor('admin-1', 'admin'));
  });

  it('keys the limit by the actor, not the IP', async () => {
    await send('user-1', 60);
    // A new IP does not reset the actor's counter.
    await expect429(contextFor('user-1', 'self', '198.51.100.4'));
    // Another actor on the same IP has their own counter.
    await expect(guard.canActivate(contextFor('user-2'))).resolves.toBe(true);
  });

  it('opens again after the window', async () => {
    await send('user-1', 60);
    await expect429(contextFor('user-1'));

    // The block lasts one window after going over.
    jest.advanceTimersByTime(
      2 * settings.THROTTLE_TRANSFORMATION_HISTORY_TTL + 1,
    );
    await expect(guard.canActivate(contextFor('user-1'))).resolves.toBe(true);
  });

  it('rejects a request without a user (wiring mistake)', async () => {
    await expect(
      guard.canActivate(contextFor(undefined)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it.each([
    ['Self', TransformationHistoryController.prototype['ownHistory'] as object],
    [
      'Admin',
      AdminTransformationHistoryController.prototype['userHistory'] as object,
    ],
  ])('is on the %s route and replaces the global limit', (_name, handler) => {
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
      TransformationHistoryThrottleGuard,
    ]);
    expect(Reflect.getMetadata('THROTTLER:SKIPdefault', handler)).toBe(true);
  });
});
