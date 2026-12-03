import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';

import { RbacManageInvariantError } from '@/modules/rbac/rbac-policy-change.service';
import { RbacPolicyUnavailableError } from '@/modules/rbac/rbac-policy-snapshot.service';
import {
  USERS_WRITE_OPERATION_KEY,
  UsersWriteAuditLogger,
  UsersWriteUnavailableError,
} from './users-write-audit';
import {
  sentFieldNames,
  UsersWriteAuditInterceptor,
} from './users-write-audit.interceptor';
import { EmailTakenError, UserNotEditableError } from './users.service';

describe('UsersWriteAuditInterceptor', () => {
  const ALICE = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
  const BOB = '1c7a4d2f-8e3b-4d6c-af90-2b3c4d5e6f70';

  let record: jest.Mock;
  let interceptor: UsersWriteAuditInterceptor;

  function update() {}
  Reflect.defineMetadata(USERS_WRITE_OPERATION_KEY, 'profile_update', update);
  function clearPhoto() {}
  Reflect.defineMetadata(USERS_WRITE_OPERATION_KEY, 'photo_clear', clearPhoto);
  function unmarked() {}

  const contextFor = (
    handler: () => void,
    body: unknown = { displayName: 'Ann' },
    user: { id: string } | undefined = { id: ALICE },
  ): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ user, params: { userId: BOB }, body }),
        getResponse: () => ({ elapsedTime: 3.2 }),
      }),
      getHandler: () => handler,
    }) as unknown as ExecutionContext;

  const run = (context: ExecutionContext, handle: CallHandler['handle']) =>
    lastValueFrom(interceptor.intercept(context, { handle })).catch(
      () => undefined,
    );

  const failWith = (error: unknown) => () => throwError(() => error);

  beforeEach(() => {
    record = jest.fn();
    interceptor = new UsersWriteAuditInterceptor(new Reflector(), {
      record,
    } as unknown as UsersWriteAuditLogger);
  });

  it('logs a successful PATCH with actor, target and field names', async () => {
    await run(
      contextFor(update, { displayName: 'Ann', status: 'blocked' }),
      () => of({}),
    );

    expect(record).toHaveBeenCalledWith({
      operation: 'profile_update',
      actorUserId: ALICE,
      targetUserId: BOB,
      fields: ['displayName', 'status'],
      result: 200,
      reason: undefined,
      durationMs: 3,
    });
  });

  it('logs a photo removal as 204, without fields', async () => {
    await run(contextFor(clearPhoto), () => of(undefined));

    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'photo_clear',
        fields: undefined,
        result: 204,
      }),
    );
  });

  it('logs a 403 without the target: the actor was not admitted', async () => {
    await run(contextFor(update), failWith(new ForbiddenException()));

    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ targetUserId: undefined, result: 403 }),
    );
  });

  it('logs an RBAC outage of the update_any check without the target', async () => {
    await run(
      contextFor(update),
      failWith(new RbacPolicyUnavailableError('rbac_snapshot')),
    );

    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        targetUserId: undefined,
        result: 503,
        reason: 'rbac_snapshot',
      }),
    );
  });

  it.each([
    [new EmailTakenError(), 409, 'email_conflict'],
    [new UserNotEditableError(), 409, 'user_not_editable'],
    [new RbacManageInvariantError(), 409, 'last_rbac_manager'],
    [new UsersWriteUnavailableError('database', 'down'), 503, 'database'],
    [new UsersWriteUnavailableError('storage', 'down'), 503, 'storage'],
    [new NotFoundException(), 404, undefined],
    [new BadRequestException(), 400, undefined],
    [new Error('bug'), 500, undefined],
  ])('logs %p as %i with reason %p', async (error, result, reason) => {
    await run(contextFor(update), failWith(error));

    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ targetUserId: BOB, result, reason }),
    );
  });

  it('passes the error on unchanged', async () => {
    const error = new EmailTakenError();

    await expect(
      lastValueFrom(
        interceptor.intercept(contextFor(update), { handle: failWith(error) }),
      ),
    ).rejects.toBe(error);
  });

  it('does nothing on a route without an operation', async () => {
    await run(contextFor(unmarked), () => of({}));

    expect(record).not.toHaveBeenCalled();
  });

  describe('sentFieldNames', () => {
    it('keeps only allowlisted names, in a fixed order', () => {
      expect(
        sentFieldNames({ status: 'blocked', displayName: 'x', email: 'e' }),
      ).toEqual(['displayName', 'email', 'status']);
    });

    it('never returns an unknown key: the client chose it', () => {
      expect(
        sentFieldNames({ 'ann@example.com': 1, 'x\nfake=line': 2 }),
      ).toEqual([]);
    });

    it.each([undefined, null, 'text', ['displayName']])(
      'returns nothing for a body that is not an object (%p)',
      (body) => {
        expect(sentFieldNames(body)).toEqual([]);
      },
    );
  });
});
