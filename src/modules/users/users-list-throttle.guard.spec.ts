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
import { AdminUsersController } from './admin-users.controller';
import { UsersListAuditLogger } from './users-list-audit';
import { UsersListThrottleGuard } from './users-list-throttle.guard';

describe('UsersListThrottleGuard', () => {
  const IP_A = '203.0.113.7';
  const IP_B = '198.51.100.4';

  const settings: Record<string, number> = {
    THROTTLE_USERS_LIST_TTL: 60000,
    THROTTLE_USERS_LIST_ACTOR_LIMIT: 60,
    THROTTLE_USERS_LIST_IP_LIMIT: 120,
  };

  // The real in-memory storage: the test checks the actual counting.
  let storage: ThrottlerStorageService;
  let guard: UsersListThrottleGuard;
  let audit: { record: jest.Mock };

  const contextFor = (
    userId: string | undefined,
    ip: string,
    query: Record<string, string> = {},
  ) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          ip,
          query,
          user: userId ? { id: userId } : undefined,
        }),
        getResponse: () => ({ elapsedTime: 3.4 }),
      }),
    }) as unknown as ExecutionContext;

  const send = async (userId: string, ip: string, times: number) => {
    for (let i = 0; i < times; i++) {
      await guard.canActivate(contextFor(userId, ip));
    }
  };

  const expect429 = async (userId: string, ip: string) => {
    const error = await guard
      .canActivate(contextFor(userId, ip))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(
      HttpStatus.TOO_MANY_REQUESTS,
    );
    expect((error as HttpException).getResponse()).toMatchObject({
      code: ErrorCode.RATE_LIMIT_EXCEEDED,
    });
  };

  beforeEach(() => {
    jest.useFakeTimers();
    storage = new ThrottlerStorageService();
    audit = { record: jest.fn() };
    guard = new UsersListThrottleGuard(
      storage,
      { get: (key: string) => settings[key] } as unknown as ConfigService,
      audit as unknown as UsersListAuditLogger,
    );
  });

  afterEach(() => {
    storage.onApplicationShutdown();
    jest.useRealTimers();
  });

  it('allows 60 requests per actor, then 429', async () => {
    await send('admin-1', IP_A, 60);
    await expect429('admin-1', IP_A);
  });

  it('keys the actor limit by the user, not the IP', async () => {
    await send('admin-1', IP_A, 60);
    // A new IP does not reset the actor's counter.
    await expect429('admin-1', IP_B);
    // Another actor on the same IP is still under both limits.
    await expect(guard.canActivate(contextFor('admin-2', IP_A))).resolves.toBe(
      true,
    );
  });

  it('allows 120 requests per IP across actors, then 429', async () => {
    await send('admin-1', IP_A, 60);
    await send('admin-2', IP_A, 60);
    // admin-3 is under its own limit, but the IP is spent.
    await expect429('admin-3', IP_A);
    // Another IP is not affected.
    await expect(guard.canActivate(contextFor('admin-3', IP_B))).resolves.toBe(
      true,
    );
  });

  it('does not spend the IP budget once the actor is over', async () => {
    await send('admin-1', IP_A, 60);
    for (let i = 0; i < 10; i++) {
      await expect429('admin-1', IP_A);
    }
    // 60 counted on the IP, not 70: two more actors still fit 60 more.
    await send('admin-2', IP_A, 60);
    await expect429('admin-3', IP_A);
  });

  it('opens again after the window', async () => {
    await send('admin-1', IP_A, 60);
    await expect429('admin-1', IP_A);

    // The block lasts one window after going over.
    jest.advanceTimersByTime(2 * settings.THROTTLE_USERS_LIST_TTL + 1);
    await expect(guard.canActivate(contextFor('admin-1', IP_A))).resolves.toBe(
      true,
    );
  });

  it('logs each 429 with the limit hit, never the IP or query values', async () => {
    await send('admin-1', IP_A, 60);
    expect(audit.record).not.toHaveBeenCalled();

    await guard
      .canActivate(
        contextFor('admin-1', IP_A, { searchBy: 'email', q: 'ann@x.test' }),
      )
      .catch(() => undefined);

    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith({
      actorUserId: 'admin-1',
      result: HttpStatus.TOO_MANY_REQUESTS,
      reason: 'rate_limit',
      limit: 'actor',
      params: 'searchBy,q',
      durationMs: 3,
    });
  });

  it('logs the IP limit when that one is hit first', async () => {
    await send('admin-1', IP_A, 60);
    await send('admin-2', IP_A, 60);
    await guard.canActivate(contextFor('admin-3', IP_A)).catch(() => undefined);

    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ actorUserId: 'admin-3', limit: 'ip' }),
    );
  });

  it('rejects a request without a user (wiring mistake)', async () => {
    await expect(
      guard.canActivate(contextFor(undefined, IP_A)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('is on GET /admin/users and replaces the global limit', () => {
    const handler = AdminUsersController.prototype['list'];
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
      UsersListThrottleGuard,
    ]);
    expect(Reflect.getMetadata('THROTTLER:SKIPdefault', handler)).toBe(true);
  });
});
