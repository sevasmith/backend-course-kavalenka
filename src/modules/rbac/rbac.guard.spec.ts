import {
  ExecutionContext,
  ForbiddenException,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ClsServiceManager } from 'nestjs-cls';

import {
  AuditWithoutUserIds,
  Public,
  ReceiptHeader,
  RequirePermission,
} from './rbac.decorators';
import { AuthenticatedRequest, RbacGuard } from './rbac.guard';
import { RbacAuditLogger } from './rbac-audit.logger';
import { RbacAuthorizationService } from './rbac-authorization.service';
import { RbacPolicyUnavailableError } from './rbac-policy-snapshot.service';

class TestController {
  @Public()
  open() {}

  @RequirePermission('users', 'read')
  protected() {}

  undeclared() {}

  @Public()
  @RequirePermission('users', 'read')
  ambiguous() {}

  @RequirePermission('Users', 'read')
  invalid() {}

  @RequirePermission('users', 'delete')
  remove() {}

  @AuditWithoutUserIds()
  @RequirePermission('users', 'delete')
  removeWithoutIds() {}

  @ReceiptHeader('Deletion-Receipt')
  byReceipt() {}

  @ReceiptHeader('Deletion-Receipt')
  @RequirePermission('users', 'delete')
  byReceiptOrPair() {}
}

@Public()
class PublicController {
  open() {}
}

function contextFor(
  controller: new () => object,
  method: string,
  request: AuthenticatedRequest = {},
): ExecutionContext {
  return {
    getClass: () => controller,
    getHandler: () =>
      (controller.prototype as Record<string, () => void>)[method],
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('RbacGuard', () => {
  let guard: RbacGuard;
  let authorize: jest.Mock;
  let accessDenied: jest.Mock;
  let accessGranted: jest.Mock;
  let accessUnavailable: jest.Mock;

  afterEach(() => jest.restoreAllMocks());

  beforeEach(() => {
    authorize = jest.fn();
    accessDenied = jest.fn();
    accessGranted = jest.fn();
    accessUnavailable = jest.fn();
    guard = new RbacGuard(
      new Reflector(),
      { authorize } as unknown as RbacAuthorizationService,
      {
        accessDenied,
        accessGranted,
        accessUnavailable,
      } as unknown as RbacAuditLogger,
    );
  });

  it('logs a denial with ids only, and nothing when allowed', async () => {
    authorize
      .mockResolvedValueOnce({ allowed: false, policyVersion: 7 })
      .mockResolvedValueOnce({ allowed: true, policyVersion: 7 });
    const request = { user: { id: 'alice' }, id: 'req-1' };

    await expect(
      guard.canActivate(contextFor(TestController, 'protected', request)),
    ).rejects.toThrow(ForbiddenException);
    expect(accessDenied).toHaveBeenCalledWith(
      {
        actorUserId: 'alice',
        permission: 'users',
        action: 'read',
        operation: 'TestController.protected',
        requestId: 'req-1',
        policyVersion: 7,
      },
      'permission_denied',
    );

    await guard.canActivate(contextFor(TestController, 'protected', request));
    expect(accessDenied).toHaveBeenCalledTimes(1);
    // `users@read` is not critical: its admission is not logged.
    expect(accessGranted).not.toHaveBeenCalled();
  });

  it('lets public routes through without a user or a check', async () => {
    await expect(
      guard.canActivate(contextFor(TestController, 'open')),
    ).resolves.toBe(true);
    expect(authorize).not.toHaveBeenCalled();
  });

  it('applies @Public() on the controller class to its routes', async () => {
    await expect(
      guard.canActivate(contextFor(PublicController, 'open')),
    ).resolves.toBe(true);
  });

  it('allows a user who holds the declared permission', async () => {
    authorize.mockResolvedValue({ allowed: true, policyVersion: 1 });

    await expect(
      guard.canActivate(
        contextFor(TestController, 'protected', { user: { id: 'alice' } }),
      ),
    ).resolves.toBe(true);
    expect(authorize).toHaveBeenCalledWith('alice', 'users', 'read');
  });

  it('returns 403 for a user without the permission', async () => {
    authorize.mockResolvedValue({ allowed: false, policyVersion: 1 });

    await expect(
      guard.canActivate(
        contextFor(TestController, 'protected', { user: { id: 'alice' } }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('returns 401 when there is no authenticated user', async () => {
    await expect(
      guard.canActivate(contextFor(TestController, 'protected')),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(authorize).not.toHaveBeenCalled();
  });

  it('logs and passes on the unavailable policy error instead of a 403', async () => {
    const error = new RbacPolicyUnavailableError('rbac_snapshot');
    authorize.mockRejectedValue(error);

    await expect(
      guard.canActivate(
        contextFor(TestController, 'protected', {
          user: { id: 'alice' },
          id: 'req-2',
        }),
      ),
    ).rejects.toBe(error);
    expect(accessUnavailable).toHaveBeenCalledWith(
      {
        actorUserId: 'alice',
        permission: 'users',
        action: 'read',
        operation: 'TestController.protected',
        requestId: 'req-2',
      },
      'rbac_snapshot',
    );
    expect(accessDenied).not.toHaveBeenCalled();
  });

  it('rethrows other errors from the check without an audit line', async () => {
    authorize.mockRejectedValue(new Error('bug'));

    await expect(
      guard.canActivate(
        contextFor(TestController, 'protected', { user: { id: 'alice' } }),
      ),
    ).rejects.toThrow('bug');
    expect(accessUnavailable).not.toHaveBeenCalled();
  });

  it('logs the admission to a critical operation with the policy version', async () => {
    authorize.mockResolvedValue({ allowed: true, policyVersion: 4 });

    await expect(
      guard.canActivate(
        contextFor(TestController, 'remove', {
          user: { id: 'alice' },
          id: 'req-3',
        }),
      ),
    ).resolves.toBe(true);
    expect(accessGranted).toHaveBeenCalledWith({
      actorUserId: 'alice',
      permission: 'users',
      action: 'delete',
      operation: 'TestController.remove',
      requestId: 'req-3',
      policyVersion: 4,
    });
  });

  describe('@AuditWithoutUserIds() (1.6 §1.5), with the real audit logger', () => {
    const cls = ClsServiceManager.getClsService();
    let log: jest.SpyInstance;
    let warn: jest.SpyInstance;

    beforeEach(() => {
      log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      guard = new RbacGuard(
        new Reflector(),
        { authorize } as unknown as RbacAuthorizationService,
        new RbacAuditLogger(),
      );
    });

    const run = (method: string) =>
      cls.run(() =>
        guard.canActivate(
          contextFor(TestController, method, {
            user: { id: 'alice' },
            id: 'req-5',
          }),
        ),
      );

    it('logs an admission without the actor id on a marked route', async () => {
      authorize.mockResolvedValue({ allowed: true, policyVersion: 4 });

      await expect(run('removeWithoutIds')).resolves.toBe(true);
      expect(log).toHaveBeenCalledWith(
        'rbac.access.granted permission=users action=delete operation=TestController.removeWithoutIds requestId=req-5 policyVersion=4 result=allowed',
      );
    });

    it('logs a denial without the actor id on a marked route', async () => {
      authorize.mockResolvedValue({ allowed: false, policyVersion: 4 });

      await expect(run('removeWithoutIds')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(warn).toHaveBeenCalledWith(
        'rbac.access.denied permission=users action=delete operation=TestController.removeWithoutIds requestId=req-5 policyVersion=4 category=permission_denied result=403',
      );
    });

    it('keeps the actor id on a route without the marker', async () => {
      authorize.mockResolvedValue({ allowed: true, policyVersion: 4 });

      await expect(run('remove')).resolves.toBe(true);
      expect(log).toHaveBeenCalledWith(
        'rbac.access.granted actorUserId=alice permission=users action=delete operation=TestController.remove requestId=req-5 policyVersion=4 result=allowed',
      );
    });
  });

  describe('receipt routes', () => {
    // Fastify lowercases header names.
    const withReceipt = { headers: { 'deletion-receipt': 'r-1' } };

    it.each(['byReceipt', 'byReceiptOrPair'])(
      '%s with the header: skips RBAC and leaves the receipt to the handler',
      async (method) => {
        // No user: the access check was skipped too.
        await expect(
          guard.canActivate(contextFor(TestController, method, withReceipt)),
        ).resolves.toBe(true);
        expect(authorize).not.toHaveBeenCalled();
      },
    );

    it('receipt only, without the header: 401, never a permission check', async () => {
      await expect(
        guard.canActivate(
          contextFor(TestController, 'byReceipt', {
            user: { id: 'alice' },
            headers: {},
          }),
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(authorize).not.toHaveBeenCalled();
    });

    it('receipt + pair, without the header: checks the pair as usual', async () => {
      authorize.mockResolvedValue({ allowed: false, policyVersion: 1 });

      await expect(
        guard.canActivate(
          contextFor(TestController, 'byReceiptOrPair', {
            user: { id: 'alice' },
            headers: {},
          }),
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(authorize).toHaveBeenCalledWith('alice', 'users', 'delete');
    });
  });

  it.each(['undeclared', 'ambiguous', 'invalid'])(
    'blocks a route with %s access with 503',
    async (method) => {
      const logError = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation();

      await expect(
        guard.canActivate(
          contextFor(TestController, method, { user: { id: 'alice' } }),
        ),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(authorize).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(
            `^access\\.refused status=503 category=route_configuration ` +
              `operation=TestController\\.${method} detail=${method}`,
          ),
        ),
      );
    },
  );
});
