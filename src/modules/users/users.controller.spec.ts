import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
  StreamableFile,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  INTERCEPTORS_METADATA,
} from '@nestjs/common/constants';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';

import { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { StrictValidationPipe } from '@/core/http/strict-json-body';
import { RbacOwnershipService } from '@/modules/rbac/rbac-ownership.service';
import { RbacPolicyUnavailableError } from '@/modules/rbac/rbac-policy-snapshot.service';
import { REQUIRED_PERMISSION_KEY } from '@/modules/rbac/rbac.decorators';
import type { StorageAdapter } from '@/core/storage/storage.types';
import { IdempotencyKey, OptionalIdempotencyKey } from './idempotency-key';
import type { ModuleRef } from '@nestjs/core';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import type { ExecutionContext } from '@nestjs/common';
import { RECEIPT_HEADER_KEY } from '@/modules/rbac/rbac.decorators';
import type { RbacGuard } from '@/modules/rbac/rbac.guard';
import type { UpdateUserDto } from './dto/update-user.dto';
import { UserProfileSource } from './dto/user-profile.dto';
import {
  HEADER_FORMAT_KEY,
  OPTIONAL_HEADER_FORMAT_KEY,
  PARAM_FORMAT_KEY,
} from '@/core/http/param-format.guard';
import { USER_ID_PATTERN } from './user-id';
import { UserStatus } from './user.types';
import {
  USERS_READ_OPERATION_KEY,
  UsersReadUnavailableError,
} from './users-read-audit';
import { UsersReadAuditInterceptor } from './users-read-audit.interceptor';
import { UsersReadThrottleGuard } from './users-read-throttle.guard';
import { DeletionStatusThrottleGuard } from './deletion-status-throttle.guard';
import { USERS_WRITE_OPERATION_KEY } from './users-write-audit';
import { UsersWriteAuditInterceptor } from './users-write-audit.interceptor';
import { UsersWriteThrottleGuard } from './users-write-throttle.guard';
import { UsersController } from './users.controller';
import { EmailChangeService } from './email-change.service';
import { DeletionAcceptanceService } from './deletion-acceptance.service';
import { DeletionStatusService } from './deletion-status.service';
import { SelfDeletionService } from './self-deletion.service';
import { UserPhotoService } from './user-photo.service';
import { UsersService } from './users.service';

/** The body pipe the route really uses, so the tests cover its options. */
function bodyPipeOf(method: keyof UsersController) {
  const args = Reflect.getMetadata(
    ROUTE_ARGS_METADATA,
    UsersController,
    method,
  ) as Record<string, { pipes: unknown[] }>;
  const pipe = Object.values(args)
    .flatMap((arg) => arg.pipes)
    .find((item) => item instanceof StrictValidationPipe);
  if (!pipe) throw new Error(`${method} has no strict body`);
  return pipe;
}

describe('UsersController', () => {
  const BASE_URL = 'https://api.example.test';
  const ALICE = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
  const BOB = '1c7a4d2f-8e3b-4d6c-af90-2b3c4d5e6f70';

  let assertOwnerOrAny: jest.Mock;
  let assertExtraPermission: jest.Mock;
  let updateProfile: jest.Mock;
  let findProfileById: jest.Mock;
  let findPhotoRefById: jest.Mock;
  let read: jest.Mock;
  let start: jest.Mock;
  let resend: jest.Mock;
  let confirm: jest.Mock;
  let replace: jest.Mock;
  let clearPhoto: jest.Mock;
  let initiateDeletion: jest.Mock;
  let resendDeletion: jest.Mock;
  let findRepeat: jest.Mock;
  let confirmDeletion: jest.Mock;
  let acceptByAdmin: jest.Mock;
  let findBySelfReceipt: jest.Mock;
  let findForAdmin: jest.Mock;
  let authenticate: jest.Mock;
  let assertPermission: jest.Mock;
  let controller: UsersController;

  const profile: UserProfileSource = {
    id: BOB,
    email: 'bob@example.test',
    displayName: 'Bob',
    photoKey: 'photos/bob.webp',
    status: UserStatus.ACTIVE,
    createdAt: new Date('2026-01-01T12:00:00Z'),
    updatedAt: new Date('2026-01-02T12:00:00Z'),
  };

  const accepted = {
    confirmationRequired: true,
    method: 'otp',
    challengeId: '3f1c2b9e-8d4a-4c6b-9e1f-2a7d5c8b0e41',
    expiresInSeconds: 600,
    resendAfterSeconds: 60,
  };

  beforeEach(() => {
    assertOwnerOrAny = jest.fn().mockResolvedValue(undefined);
    assertExtraPermission = jest.fn().mockResolvedValue(undefined);
    updateProfile = jest.fn().mockResolvedValue(profile);
    findProfileById = jest.fn().mockResolvedValue(profile);
    findPhotoRefById = jest.fn();
    read = jest.fn();
    start = jest.fn().mockResolvedValue(accepted);
    resend = jest.fn().mockResolvedValue(accepted);
    confirm = jest.fn().mockResolvedValue(profile);
    replace = jest.fn().mockResolvedValue(profile);
    clearPhoto = jest.fn().mockResolvedValue(undefined);
    initiateDeletion = jest.fn().mockResolvedValue(accepted);
    resendDeletion = jest.fn().mockResolvedValue(accepted);
    findRepeat = jest.fn().mockResolvedValue(null);
    confirmDeletion = jest.fn();
    acceptByAdmin = jest.fn();
    findBySelfReceipt = jest.fn();
    findForAdmin = jest.fn();
    authenticate = jest.fn();
    assertPermission = jest.fn().mockResolvedValue(undefined);
    const config: Record<string, string> = {
      PUBLIC_API_BASE_URL: BASE_URL,
      AUTH_COOKIE_SAME_SITE: 'strict',
    };
    controller = new UsersController(
      {
        findProfileById,
        findPhotoRefById,
        updateProfile,
        clearPhoto,
      } as unknown as UsersService,
      {
        assertOwnerOrAny,
        assertExtraPermission,
      } as unknown as RbacOwnershipService,
      { read } as unknown as StorageAdapter,
      { start, resend, confirm } as unknown as EmailChangeService,
      { replace } as unknown as UserPhotoService,
      {
        initiate: initiateDeletion,
        resend: resendDeletion,
        findRepeat,
        confirm: confirmDeletion,
      } as unknown as SelfDeletionService,
      { acceptByAdmin } as unknown as DeletionAcceptanceService,
      { findBySelfReceipt, findForAdmin } as unknown as DeletionStatusService,
      { assertPermission } as unknown as RbacGuard,
      { get: () => ({ authenticate }) } as unknown as ModuleRef,
      { get: (key: string) => config[key] } as unknown as ConfigService,
    );
  });

  it('declares the userId format for every route, checked before auth', () => {
    expect(Reflect.getMetadata(PARAM_FORMAT_KEY, UsersController)).toEqual({
      userId: USER_ID_PATTERN,
    });
  });

  it.each(['findOne', 'findPhoto'] as const)(
    '%s uses the per-user read limit instead of the global per-IP one',
    (handler) => {
      const method = UsersController.prototype[handler];
      expect(Reflect.getMetadata(GUARDS_METADATA, method)).toEqual([
        UsersReadThrottleGuard,
      ]);
      // `@SkipThrottle()` turns off the `default` (global) throttler.
      expect(Reflect.getMetadata('THROTTLER:SKIPdefault', method)).toBe(true);
    },
  );

  it('findDeletionStatus uses the per-IP status limit instead of the global one', () => {
    const method = UsersController.prototype['findDeletionStatus'];
    expect(Reflect.getMetadata(GUARDS_METADATA, method)).toEqual([
      DeletionStatusThrottleGuard,
    ]);
    expect(Reflect.getMetadata('THROTTLER:SKIPdefault', method)).toBe(true);
  });

  it.each([
    ['update', 'profile_update'],
    ['replacePhoto', 'photo_replace'],
    ['clearPhoto', 'photo_clear'],
  ] as const)('%s is audited as the %s operation', (handler, operation) => {
    const method = UsersController.prototype[handler];
    expect(Reflect.getMetadata(USERS_WRITE_OPERATION_KEY, method)).toBe(
      operation,
    );
    expect(Reflect.getMetadata(INTERCEPTORS_METADATA, method)).toEqual([
      UsersWriteAuditInterceptor,
    ]);
  });

  it.each(['update', 'replacePhoto', 'clearPhoto'] as const)(
    '%s uses the shared per-user change limit',
    (handler) => {
      const method = UsersController.prototype[handler];
      expect(Reflect.getMetadata(GUARDS_METADATA, method)).toEqual([
        UsersWriteThrottleGuard,
      ]);
    },
  );

  it.each([
    'startEmailChange',
    'resendEmailChange',
    'confirmEmailChange',
    'startDeletionChallenge',
    'resendDeletionChallenge',
  ] as const)(
    '%s has no change-limit guard (emails are limited in the service)',
    (handler) => {
      const method = UsersController.prototype[handler];
      expect(Reflect.getMetadata(GUARDS_METADATA, method)).toBeUndefined();
    },
  );

  it.each([
    ['findOne', 'profile'],
    ['findPhoto', 'photo'],
  ] as const)('%s is audited as the %s operation', (handler, operation) => {
    const method = UsersController.prototype[handler];
    expect(Reflect.getMetadata(USERS_READ_OPERATION_KEY, method)).toBe(
      operation,
    );
    expect(Reflect.getMetadata(INTERCEPTORS_METADATA, method)).toEqual([
      UsersReadAuditInterceptor,
    ]);
  });

  it('requires users@read on the route', () => {
    expect(
      Reflect.getMetadata(
        REQUIRED_PERMISSION_KEY,
        Reflect.get(UsersController.prototype, 'findOne') as object,
      ),
    ).toEqual({ permission: 'users', action: 'read' });
  });

  it('checks ownership with users@read_any, actor and target as given', async () => {
    await controller.findOne(ALICE, BOB);

    expect(assertOwnerOrAny).toHaveBeenCalledWith({
      actorUserId: ALICE,
      ownerId: BOB,
      permission: 'users',
      anyAction: 'read_any',
      operation: 'UsersController.findOne',
    });
  });

  it('returns the safe profile, without photoKey', async () => {
    const result = await controller.findOne(ALICE, BOB);

    expect(result).toEqual({
      id: BOB,
      email: 'bob@example.test',
      displayName: 'Bob',
      photoUrl: `${BASE_URL}/users/${BOB}/photo`,
      status: UserStatus.ACTIVE,
      createdAt: '2026-01-01T12:00:00.000Z',
      updatedAt: '2026-01-02T12:00:00.000Z',
    });
    expect(result).not.toHaveProperty('photoKey');
  });

  it.each([[UserStatus.DELETING], [UserStatus.DELETED]])(
    'still returns the profile of a %s user, without photoUrl',
    async (status) => {
      findProfileById.mockResolvedValue({ ...profile, status });

      const result = await controller.findOne(ALICE, BOB);

      expect(result.status).toBe(status);
      expect(result.photoUrl).toBeNull();
    },
  );

  it('runs the ownership check before the lookup', async () => {
    await controller.findOne(ALICE, BOB);

    expect(assertOwnerOrAny.mock.invocationCallOrder[0]).toBeLessThan(
      findProfileById.mock.invocationCallOrder[0],
    );
  });

  it('never looks up the target when ownership is denied', async () => {
    assertOwnerOrAny.mockRejectedValue(
      new ForbiddenException(apiError(ErrorCode.OWNERSHIP_DENIED, 'x')),
    );

    await expect(controller.findOne(ALICE, BOB)).rejects.toThrow(
      ForbiddenException,
    );
    expect(findProfileById).not.toHaveBeenCalled();
  });

  it('passes an RBAC outage through and never looks up the target', async () => {
    const outage = new RbacPolicyUnavailableError('rbac_snapshot');
    assertOwnerOrAny.mockRejectedValue(outage);

    await expect(controller.findOne(ALICE, BOB)).rejects.toBe(outage);
    expect(findProfileById).not.toHaveBeenCalled();
  });

  it('answers 404 not_found when there is no such user', async () => {
    findProfileById.mockResolvedValue(null);

    const error = await controller.findOne(ALICE, BOB).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toEqual(
      apiError(ErrorCode.NOT_FOUND, 'User not found'),
    );
  });

  it('passes a database 503 through', async () => {
    const outage = new ServiceUnavailableException();
    findProfileById.mockRejectedValue(outage);

    await expect(controller.findOne(ALICE, BOB)).rejects.toBe(outage);
  });

  describe('findPhoto', () => {
    const KEY = 'photos/bob.webp';
    let headers: Record<string, string>;
    let reply: FastifyReply;

    const photoRef = (status: UserStatus, photoKey: string | null = KEY) => ({
      id: BOB,
      status,
      photoKey,
    });

    const findPhoto = () => controller.findPhoto(ALICE, BOB, reply);

    beforeEach(() => {
      headers = {};
      reply = {
        header: jest.fn(function (
          this: FastifyReply,
          name: string,
          value: string,
        ) {
          headers[name] = value;
          return this;
        }),
      } as unknown as FastifyReply;
      findPhotoRefById.mockResolvedValue(photoRef(UserStatus.ACTIVE));
      read.mockResolvedValue({
        status: 'found',
        stream: Readable.from([Buffer.from('webp-bytes')]),
      });
    });

    it('requires users@read on the route', () => {
      expect(
        Reflect.getMetadata(
          REQUIRED_PERMISSION_KEY,
          Reflect.get(UsersController.prototype, 'findPhoto') as object,
        ),
      ).toEqual({ permission: 'users', action: 'read' });
    });

    it('streams the object by the stored key with the photo headers', async () => {
      const result = await findPhoto();

      expect(read).toHaveBeenCalledWith(KEY);
      expect(result).toBeInstanceOf(StreamableFile);
      expect(headers).toEqual({
        'Content-Type': 'image/webp',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=300',
      });
    });

    it('checks ownership with users@read_any before the lookup', async () => {
      await findPhoto();

      expect(assertOwnerOrAny).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: ALICE,
          ownerId: BOB,
          anyAction: 'read_any',
          operation: 'UsersController.findPhoto',
        }),
      );
      expect(assertOwnerOrAny.mock.invocationCallOrder[0]).toBeLessThan(
        findPhotoRefById.mock.invocationCallOrder[0],
      );
    });

    it('touches neither the DB nor storage when ownership is denied', async () => {
      assertOwnerOrAny.mockRejectedValue(
        new ForbiddenException(apiError(ErrorCode.OWNERSHIP_DENIED, 'x')),
      );

      await expect(findPhoto()).rejects.toThrow(ForbiddenException);
      expect(findPhotoRefById).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    });

    it.each([
      ['there is no such user', null],
      ['there is no photo key', photoRef(UserStatus.ACTIVE, null)],
      ['the user is deleting', photoRef(UserStatus.DELETING)],
      ['the user is deleted', photoRef(UserStatus.DELETED)],
    ])('answers 404 without touching storage when %s', async (_name, ref) => {
      findPhotoRefById.mockResolvedValue(ref);

      const error = await findPhoto().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(NotFoundException);
      expect((error as NotFoundException).getResponse()).toEqual(
        apiError(ErrorCode.NOT_FOUND, 'User not found'),
      );
      expect(read).not.toHaveBeenCalled();
      expect(headers).toEqual({});
    });

    it.each([[UserStatus.PENDING], [UserStatus.BLOCKED]])(
      'serves the photo of a %s user',
      async (status) => {
        findPhotoRefById.mockResolvedValue(photoRef(status));

        await expect(findPhoto()).resolves.toBeInstanceOf(StreamableFile);
      },
    );

    it.each([
      ['unavailable', 'storage'],
      ['not_found', 'photo_object_missing'],
    ])(
      'answers 503 without photo headers when storage returns %s',
      async (status, reason) => {
        read.mockResolvedValue({ status });

        const error = await findPhoto().catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ServiceUnavailableException);
        expect((error as ServiceUnavailableException).getResponse()).toEqual(
          apiError(
            ErrorCode.SERVICE_UNAVAILABLE,
            'User photo is temporarily unavailable',
          ),
        );
        // The same 503 for the client; the audit line tells them apart.
        expect((error as UsersReadUnavailableError).reason).toBe(reason);
        expect(headers).toEqual({});
      },
    );

    it('passes a database 503 through without touching storage', async () => {
      const outage = new ServiceUnavailableException();
      findPhotoRefById.mockRejectedValue(outage);

      await expect(findPhoto()).rejects.toBe(outage);
      expect(read).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    const forbidden = () =>
      new ForbiddenException(
        apiError(ErrorCode.PERMISSION_DENIED, 'Not allowed'),
      );

    it('requires users@update on the route', () => {
      expect(
        Reflect.getMetadata(
          REQUIRED_PERMISSION_KEY,
          Reflect.get(UsersController.prototype, 'update') as object,
        ),
      ).toEqual({ permission: 'users', action: 'update' });
    });

    it('checks ownership with users@update_any, actor and target as given', async () => {
      await controller.update(ALICE, BOB, { displayName: 'Bob' });

      expect(assertOwnerOrAny).toHaveBeenCalledWith({
        actorUserId: ALICE,
        ownerId: BOB,
        permission: 'users',
        anyAction: 'update_any',
        operation: 'UsersController.update',
      });
    });

    it('Self changing only displayName needs no extra right', async () => {
      await controller.update(ALICE, ALICE, { displayName: 'Ann' });

      expect(assertExtraPermission).not.toHaveBeenCalled();
      expect(updateProfile).toHaveBeenCalledWith(ALICE, { displayName: 'Ann' });
    });

    it.each<[string, UpdateUserDto]>([
      ['email', { email: 'new@example.test' }],
      ['status', { status: UserStatus.BLOCKED }],
      ['email with displayName', { displayName: 'A', email: 'a@example.test' }],
    ])(
      'Self sending %s needs users@update_any (permission_denied otherwise)',
      async (_name, body) => {
        assertExtraPermission.mockRejectedValue(forbidden());

        await expect(
          controller.update(ALICE, ALICE, body),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(assertExtraPermission).toHaveBeenCalledWith({
          actorUserId: ALICE,
          targetId: ALICE,
          permission: 'users',
          action: 'update_any',
          operation: 'UsersController.update',
        });
        // Rights first: the database is never reached.
        expect(updateProfile).not.toHaveBeenCalled();
      },
    );

    it('an admin may change their own email directly', async () => {
      await controller.update(ALICE, ALICE, { email: 'new@example.test' });

      expect(updateProfile).toHaveBeenCalledWith(ALICE, {
        email: 'new@example.test',
      });
    });

    it('for someone else, the ownership check already covers email and status', async () => {
      await controller.update(ALICE, BOB, { status: UserStatus.BLOCKED });

      expect(assertExtraPermission).not.toHaveBeenCalled();
      expect(updateProfile).toHaveBeenCalledWith(BOB, {
        status: UserStatus.BLOCKED,
      });
    });

    it('a foreign target without users@update_any: 403 before any lookup', async () => {
      assertOwnerOrAny.mockRejectedValue(
        new ForbiddenException(apiError(ErrorCode.OWNERSHIP_DENIED, 'No')),
      );

      await expect(
        controller.update(ALICE, BOB, { displayName: 'Bob' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(updateProfile).not.toHaveBeenCalled();
    });

    it('returns the safe profile, without photoKey', async () => {
      const result = await controller.update(ALICE, BOB, {
        displayName: 'Bob',
      });

      expect(result).toEqual({
        id: BOB,
        email: 'bob@example.test',
        displayName: 'Bob',
        photoUrl: `${BASE_URL}/users/${BOB}/photo`,
        status: UserStatus.ACTIVE,
        createdAt: '2026-01-01T12:00:00.000Z',
        updatedAt: '2026-01-02T12:00:00.000Z',
      });
      expect(result).not.toHaveProperty('photoKey');
    });

    it('passes 404 and 409 from the service through unchanged', async () => {
      const notFound = new NotFoundException('User not found');
      updateProfile.mockRejectedValue(notFound);

      await expect(
        controller.update(ALICE, BOB, { displayName: 'Bob' }),
      ).rejects.toBe(notFound);
    });
  });

  describe.each([
    ['startEmailChange', () => start, { newEmail: 'new@example.com' }],
    ['resendEmailChange', () => resend, { challengeId: accepted.challengeId }],
  ] as const)('%s', (method, serviceMock, body) => {
    const call = (actor: string, target: string): Promise<unknown> => {
      const handler = controller[method].bind(controller) as (
        a: string,
        t: string,
        b: unknown,
      ) => Promise<unknown>;
      return handler(actor, target, body);
    };

    it('requires users@update and answers 202', () => {
      const handler = Reflect.get(UsersController.prototype, method) as object;

      expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toEqual({
        permission: 'users',
        action: 'update',
      });
      expect(Reflect.getMetadata('__httpCode__', handler)).toBe(202);
    });

    it('returns the 202 body for your own id', async () => {
      await expect(call(BOB, BOB)).resolves.toEqual(accepted);
      expect(serviceMock()).toHaveBeenCalledWith(BOB, Object.values(body)[0]);
    });

    it("someone else's id: 403 ownership_denied before the service", async () => {
      await expect(call(ALICE, BOB)).rejects.toMatchObject({
        status: 403,
        response: { code: ErrorCode.OWNERSHIP_DENIED },
      });
      expect(serviceMock()).not.toHaveBeenCalled();
      // `users@update_any` does not open this route.
      expect(assertOwnerOrAny).not.toHaveBeenCalled();
    });
  });

  describe('confirmEmailChange', () => {
    const dto = { challengeId: accepted.challengeId, code: '123456' };

    it('requires users@update and answers 200', () => {
      const handler = Reflect.get(
        UsersController.prototype,
        'confirmEmailChange',
      ) as object;

      expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toEqual({
        permission: 'users',
        action: 'update',
      });
      expect(Reflect.getMetadata('__httpCode__', handler)).toBe(200);
    });

    it('returns the safe profile, without photoKey', async () => {
      const result = await controller.confirmEmailChange(BOB, BOB, dto);

      expect(confirm).toHaveBeenCalledWith(BOB, dto);
      expect(result).toMatchObject({ id: BOB, email: 'bob@example.test' });
      expect(result).not.toHaveProperty('photoKey');
    });

    it("someone else's id: 403 ownership_denied before the service", async () => {
      await expect(
        controller.confirmEmailChange(ALICE, BOB, dto),
      ).rejects.toMatchObject({
        status: 403,
        response: { code: ErrorCode.OWNERSHIP_DENIED },
      });
      expect(confirm).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ['startDeletionChallenge', () => initiateDeletion, [BOB]],
    [
      'resendDeletionChallenge',
      () => resendDeletion,
      [BOB, accepted.challengeId],
    ],
  ] as const)('%s', (method, serviceMock, expectedArgs) => {
    const call = (actor: string, target: string): Promise<unknown> => {
      const handler = controller[method].bind(controller) as (
        a: string,
        t: string,
        b: unknown,
      ) => Promise<unknown>;
      return handler(actor, target, { challengeId: accepted.challengeId });
    };

    it('requires users@delete and answers 202', () => {
      const handler = Reflect.get(UsersController.prototype, method) as object;

      expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toEqual({
        permission: 'users',
        action: 'delete',
      });
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(202);
    });

    it('returns the 202 body for your own id', async () => {
      await expect(call(BOB, BOB)).resolves.toEqual(accepted);
      expect(serviceMock()).toHaveBeenCalledWith(...expectedArgs);
    });

    it("someone else's id: 403 ownership_denied before the service", async () => {
      await expect(call(ALICE, BOB)).rejects.toMatchObject({
        status: 403,
        response: { code: ErrorCode.OWNERSHIP_DENIED },
      });
      expect(serviceMock()).not.toHaveBeenCalled();
      // `users@delete_any` does not open this route.
      expect(assertOwnerOrAny).not.toHaveBeenCalled();
    });

    it.each([
      [
        '400',
        new BadRequestException(
          apiError(
            ErrorCode.BAD_REQUEST,
            'Invalid or expired deletion challenge',
          ),
        ),
      ],
      [
        '409',
        new ConflictException(
          apiError(
            ErrorCode.CONFLICT,
            'Account deletion has already been accepted',
          ),
        ),
      ],
      [
        '429',
        new HttpException(
          apiError(ErrorCode.RATE_LIMIT_EXCEEDED, 'Too soon', {
            retryAfterSeconds: 42,
          }),
          HttpStatus.TOO_MANY_REQUESTS,
        ),
      ],
      [
        '503 after the commit',
        new ServiceUnavailableException(
          apiError(
            ErrorCode.SERVICE_UNAVAILABLE,
            'Service temporarily unavailable',
            {
              confirmationRequired: true,
              method: 'otp',
              challengeId: accepted.challengeId,
              retryAfterSeconds: 60,
            },
          ),
        ),
      ],
    ])('passes the service %s through unchanged', async (_name, error) => {
      serviceMock().mockRejectedValue(error);

      await expect(call(BOB, BOB)).rejects.toBe(error);
    });
  });

  describe('resendDeletionChallenge body', () => {
    const pipe = bodyPipeOf('resendDeletionChallenge');
    const validate = (body: unknown) => pipe.transform(body, { type: 'body' });

    it('accepts { challengeId } as a UUID', async () => {
      await expect(
        validate({ challengeId: accepted.challengeId }),
      ).resolves.toEqual({ challengeId: accepted.challengeId });
    });

    it.each([
      ['an empty body', {}],
      ['a non-UUID challengeId', { challengeId: 'abc' }],
      ['a non-string challengeId', { challengeId: 42 }],
      ['only an unknown field', { method: 'otp' }],
      ['a JSON array', [accepted.challengeId]],
    ])('rejects %s with 400', async (_name, body) => {
      await expect(validate(body)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('strips an unknown field', async () => {
      const dto = { challengeId: accepted.challengeId };

      await expect(validate({ ...dto, method: 'otp' })).resolves.toEqual(dto);
    });
  });

  describe('confirmDeletion', () => {
    const KEY = '0123456789abcdef0123456789abcdef';
    const dto = { challengeId: accepted.challengeId, code: '123456' };
    const queuedJob = { id: KEY, userId: BOB, status: 'queued' };
    let order: string[];
    let reply: { clearCookie: jest.Mock };
    const request = {} as FastifyRequest;

    const call = () =>
      controller.confirmDeletion(
        BOB,
        KEY,
        dto,
        request,
        reply as unknown as FastifyReply,
      );

    beforeEach(() => {
      order = [];
      reply = { clearCookie: jest.fn() };
      findRepeat.mockImplementation(() => {
        order.push('repeat');
        return Promise.resolve(null);
      });
      authenticate.mockImplementation(() => {
        order.push('access');
        return Promise.resolve(BOB);
      });
      assertPermission.mockImplementation(() => {
        order.push('rbac');
        return Promise.resolve();
      });
      confirmDeletion.mockImplementation(() => {
        order.push('confirm');
        return Promise.resolve(queuedJob);
      });
    });

    /** Both auth cookies are cleared with `Max-Age=0` on their own paths. */
    const expectCookiesExpired = () => {
      expect(reply.clearCookie).toHaveBeenCalledWith(
        'access_token',
        expect.objectContaining({ path: '/', httpOnly: true }),
      );
      expect(reply.clearCookie).toHaveBeenCalledWith(
        'refresh_token',
        expect.objectContaining({ path: '/auth/refresh', httpOnly: true }),
      );
    };

    it('declares Idempotency-Key as its receipt, users@delete, and 202', () => {
      const handler = Reflect.get(
        UsersController.prototype,
        'confirmDeletion',
      ) as object;

      expect(Reflect.getMetadata(RECEIPT_HEADER_KEY, handler)).toBe(
        'Idempotency-Key',
      );
      expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toEqual({
        permission: 'users',
        action: 'delete',
      });
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(202);
    });

    it('checks the Idempotency-Key format in the first guard, before the session', () => {
      const handler = Reflect.get(
        UsersController.prototype,
        'confirmDeletion',
      ) as object;

      expect(Reflect.getMetadata(HEADER_FORMAT_KEY, handler)).toEqual({
        'Idempotency-Key': /^[0-9a-f]{32}$/,
      });
    });

    it('database down during the repeat check: 503 before the session check', async () => {
      const outage = new ServiceUnavailableException();
      findRepeat.mockRejectedValue(outage);

      await expect(call()).rejects.toBe(outage);
      expect(authenticate).not.toHaveBeenCalled();
    });

    it('RBAC unavailable: the 503 of the permission check, no service call', async () => {
      const outage = new RbacPolicyUnavailableError('rbac_snapshot');
      assertPermission.mockRejectedValue(outage);

      await expect(call()).rejects.toBe(outage);
      expect(confirmDeletion).not.toHaveBeenCalled();
    });

    it('first acceptance: repeat check, then access, users@delete, service; 202 and expired cookies', async () => {
      await expect(call()).resolves.toEqual({
        jobId: KEY,
        status: 'queued',
        statusUrl: `/users/${BOB}/deletion-status`,
      });

      expect(order).toEqual(['repeat', 'access', 'rbac', 'confirm']);
      expect(findRepeat).toHaveBeenCalledWith(BOB, KEY);
      expect(assertPermission).toHaveBeenCalledWith(
        request,
        { permission: 'users', action: 'delete' },
        'UsersController.confirmDeletion',
      );
      expect(confirmDeletion).toHaveBeenCalledWith(BOB, KEY, dto);
      expectCookiesExpired();
    });

    it('idempotent repeat: 202 with the current status, no session check, no service call', async () => {
      findRepeat.mockResolvedValue({ ...queuedJob, status: 'running' });

      await expect(call()).resolves.toEqual({
        jobId: KEY,
        status: 'running',
        statusUrl: `/users/${BOB}/deletion-status`,
      });
      expect(authenticate).not.toHaveBeenCalled();
      expect(assertPermission).not.toHaveBeenCalled();
      expect(confirmDeletion).not.toHaveBeenCalled();
      expectCookiesExpired();
    });

    it("key of another user's job: 409 before the session check", async () => {
      const conflict = new ConflictException(
        apiError(ErrorCode.CONFLICT, 'Idempotency-Key is already used'),
      );
      findRepeat.mockRejectedValue(conflict);

      await expect(call()).rejects.toBe(conflict);
      expect(authenticate).not.toHaveBeenCalled();
      expect(reply.clearCookie).not.toHaveBeenCalled();
    });

    it('no valid session: the 401 of the access check, no service call', async () => {
      const unauthorized = new HttpException(
        apiError(ErrorCode.INVALID_SESSION, 'Invalid session'),
        HttpStatus.UNAUTHORIZED,
      );
      authenticate.mockRejectedValue(unauthorized);

      await expect(call()).rejects.toBe(unauthorized);
      expect(assertPermission).not.toHaveBeenCalled();
      expect(confirmDeletion).not.toHaveBeenCalled();
      expect(reply.clearCookie).not.toHaveBeenCalled();
    });

    it('without users@delete: 403, no service call', async () => {
      assertPermission.mockRejectedValue(new ForbiddenException());

      await expect(call()).rejects.toBeInstanceOf(ForbiddenException);
      expect(confirmDeletion).not.toHaveBeenCalled();
    });

    it("someone else's id: 403 ownership_denied before the service", async () => {
      authenticate.mockResolvedValue(ALICE);

      await expect(call()).rejects.toMatchObject({
        status: 403,
        response: { code: ErrorCode.OWNERSHIP_DENIED },
      });
      expect(confirmDeletion).not.toHaveBeenCalled();
      expect(assertOwnerOrAny).not.toHaveBeenCalled();
    });

    it('a service error passes through and no cookies are sent', async () => {
      const error = new ServiceUnavailableException();
      confirmDeletion.mockRejectedValue(error);

      await expect(call()).rejects.toBe(error);
      expect(reply.clearCookie).not.toHaveBeenCalled();
    });
  });

  describe('deleteUser (admin)', () => {
    const KEY = '0123456789abcdef0123456789abcdef';
    const call = (actor = ALICE) => controller.deleteUser(actor, BOB, KEY);

    it('declares users@delete, 202, and no receipt (the usual guards run)', () => {
      const handler = Reflect.get(
        UsersController.prototype,
        'deleteUser',
      ) as object;

      expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toEqual({
        permission: 'users',
        action: 'delete',
      });
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(202);
      expect(Reflect.getMetadata(RECEIPT_HEADER_KEY, handler)).toBeUndefined();
      // 400 for a bad key comes from the first guard, before 401 / 403; a
      // missing one passes.
      expect(Reflect.getMetadata(HEADER_FORMAT_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata(OPTIONAL_HEADER_FORMAT_KEY, handler)).toEqual({
        'Idempotency-Key': /^[0-9a-f]{32}$/,
      });
    });

    it('without a key: a new random 32-hex jobId for each request', async () => {
      acceptByAdmin.mockImplementation((_userId: string, id: string) =>
        Promise.resolve({ id, status: 'queued' }),
      );

      const first = await controller.deleteUser(ALICE, BOB, undefined);
      const second = await controller.deleteUser(ALICE, BOB, undefined);

      expect(first.jobId).toMatch(/^[0-9a-f]{32}$/);
      expect(second.jobId).toMatch(/^[0-9a-f]{32}$/);
      expect(second.jobId).not.toBe(first.jobId);
      expect(acceptByAdmin).toHaveBeenCalledWith(BOB, first.jobId);
    });

    it('answers with the job of the service, not the generated id', async () => {
      acceptByAdmin.mockResolvedValue({ id: KEY, status: 'running' });

      await expect(
        controller.deleteUser(ALICE, BOB, undefined),
      ).resolves.toMatchObject({ jobId: KEY, status: 'running' });
    });

    it('RBAC unavailable on users@delete_any: 503, no lookup', async () => {
      const outage = new RbacPolicyUnavailableError('rbac_snapshot');
      assertOwnerOrAny.mockRejectedValue(outage);

      await expect(call()).rejects.toBe(outage);
      expect(acceptByAdmin).not.toHaveBeenCalled();
    });

    it.each([
      ['404 missing target', new NotFoundException()],
      [
        '503 deleting without a job / not committed',
        new ServiceUnavailableException(),
      ],
    ])('passes the service %s through', async (_name, error) => {
      acceptByAdmin.mockRejectedValue(error);

      await expect(call()).rejects.toBe(error);
    });

    it('checks users@delete_any, then accepts: 202 with jobId, status, statusUrl', async () => {
      acceptByAdmin.mockResolvedValue({ id: KEY, status: 'queued' });

      await expect(call()).resolves.toEqual({
        jobId: KEY,
        status: 'queued',
        statusUrl: `/users/${BOB}/deletion-status`,
      });
      expect(assertOwnerOrAny).toHaveBeenCalledWith({
        actorUserId: ALICE,
        ownerId: BOB,
        permission: 'users',
        anyAction: 'delete_any',
        operation: 'UsersController.deleteUser',
      });
      expect(acceptByAdmin).toHaveBeenCalledWith(BOB, KEY);
    });

    it('own id: 403 self_confirmation_required before any right or lookup', async () => {
      await expect(call(BOB)).rejects.toMatchObject({
        status: 403,
        response: { code: 'self_confirmation_required' },
      });
      expect(assertOwnerOrAny).not.toHaveBeenCalled();
      expect(acceptByAdmin).not.toHaveBeenCalled();
    });

    it('without users@delete_any: 403, no lookup', async () => {
      assertOwnerOrAny.mockRejectedValue(new ForbiddenException());

      await expect(call()).rejects.toBeInstanceOf(ForbiddenException);
      expect(acceptByAdmin).not.toHaveBeenCalled();
    });

    it('a service error passes through', async () => {
      const error = new ConflictException();
      acceptByAdmin.mockRejectedValue(error);

      await expect(call()).rejects.toBe(error);
    });
  });

  describe('findDeletionStatus', () => {
    const KEY = '0123456789abcdef0123456789abcdef';
    const job = {
      id: KEY,
      userId: BOB,
      status: 'running',
      createdAt: new Date('2026-01-01T12:00:00Z'),
      updatedAt: new Date('2026-01-01T12:00:05Z'),
      finishedAt: null,
      tombstoneEmail: 'deleted.x@example.invalid',
      attempts: 1,
      lastErrorCode: 'storage_unavailable',
    };
    const body = {
      jobId: KEY,
      status: 'running',
      createdAt: '2026-01-01T12:00:00.000Z',
      updatedAt: '2026-01-01T12:00:05.000Z',
      finishedAt: null,
    };

    const requestWith = (
      headers: Record<string, string>,
      actor?: string,
    ): FastifyRequest & { user?: { id: string } } =>
      ({ headers, user: actor ? { id: actor } : undefined }) as never;

    it('declares Deletion-Receipt as its receipt and users@delete', () => {
      const handler = Reflect.get(
        UsersController.prototype,
        'findDeletionStatus',
      ) as object;

      expect(Reflect.getMetadata(RECEIPT_HEADER_KEY, handler)).toBe(
        'Deletion-Receipt',
      );
      expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toEqual({
        permission: 'users',
        action: 'delete',
      });
    });

    it('Self: the receipt branch, no session or rights; only the safe fields', async () => {
      findBySelfReceipt.mockResolvedValue(job);

      await expect(
        controller.findDeletionStatus(
          BOB,
          requestWith({ 'deletion-receipt': KEY }),
        ),
      ).resolves.toEqual(body);
      expect(findBySelfReceipt).toHaveBeenCalledWith(BOB, KEY);
      expect(assertOwnerOrAny).not.toHaveBeenCalled();
      expect(findForAdmin).not.toHaveBeenCalled();
    });

    it('Self: the receipt wins even when a session is also there', async () => {
      findBySelfReceipt.mockResolvedValue(job);

      await controller.findDeletionStatus(
        BOB,
        requestWith({ 'deletion-receipt': KEY }, ALICE),
      );
      expect(findBySelfReceipt).toHaveBeenCalled();
      expect(findForAdmin).not.toHaveBeenCalled();
    });

    it('Admin: users@delete_any, then the lookup; 200', async () => {
      findForAdmin.mockResolvedValue(job);

      await expect(
        controller.findDeletionStatus(BOB, requestWith({}, ALICE)),
      ).resolves.toEqual(body);
      expect(assertOwnerOrAny).toHaveBeenCalledWith({
        actorUserId: ALICE,
        ownerId: BOB,
        permission: 'users',
        anyAction: 'delete_any',
        operation: 'UsersController.findDeletionStatus',
      });
      expect(findForAdmin).toHaveBeenCalledWith(BOB);
    });

    it('Admin: own id is a 403 before any right or lookup', async () => {
      await expect(
        controller.findDeletionStatus(BOB, requestWith({}, BOB)),
      ).rejects.toMatchObject({ status: 403 });
      expect(assertOwnerOrAny).not.toHaveBeenCalled();
      expect(findForAdmin).not.toHaveBeenCalled();
    });

    it('Admin: without users@delete_any, 403 and no lookup', async () => {
      assertOwnerOrAny.mockRejectedValue(new ForbiddenException());

      await expect(
        controller.findDeletionStatus(BOB, requestWith({}, ALICE)),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(findForAdmin).not.toHaveBeenCalled();
    });

    it('Self: a 404 or 503 of the receipt lookup passes through', async () => {
      for (const error of [
        new NotFoundException(),
        new ServiceUnavailableException(),
      ]) {
        findBySelfReceipt.mockRejectedValueOnce(error);
        await expect(
          controller.findDeletionStatus(
            BOB,
            requestWith({ 'deletion-receipt': KEY }),
          ),
        ).rejects.toBe(error);
      }
    });

    it('Admin: RBAC unavailable on users@delete_any is a 503, no lookup', async () => {
      const outage = new RbacPolicyUnavailableError('rbac_snapshot');
      assertOwnerOrAny.mockRejectedValue(outage);

      await expect(
        controller.findDeletionStatus(BOB, requestWith({}, ALICE)),
      ).rejects.toBe(outage);
      expect(findForAdmin).not.toHaveBeenCalled();
    });

    it('Admin: a 404 or 503 of the job lookup passes through', async () => {
      for (const error of [
        new NotFoundException(),
        new ServiceUnavailableException(),
      ]) {
        findForAdmin.mockRejectedValueOnce(error);
        await expect(
          controller.findDeletionStatus(BOB, requestWith({}, ALICE)),
        ).rejects.toBe(error);
      }
    });

    it('finishedAt only for succeeded', async () => {
      const finishedAt = new Date('2026-01-01T12:01:00Z');
      findForAdmin.mockResolvedValue({ ...job, status: 'failed', finishedAt });
      await expect(
        controller.findDeletionStatus(BOB, requestWith({}, ALICE)),
      ).resolves.toMatchObject({ status: 'failed', finishedAt: null });

      findForAdmin.mockResolvedValue({
        ...job,
        status: 'succeeded',
        finishedAt,
      });
      await expect(
        controller.findDeletionStatus(BOB, requestWith({}, ALICE)),
      ).resolves.toMatchObject({
        status: 'succeeded',
        finishedAt: '2026-01-01T12:01:00.000Z',
      });
    });
  });

  describe('Idempotency-Key header', () => {
    /** Runs the param decorator's factory against a fake request. */
    const readKey = (
      headers: Record<string, unknown>,
      decorator: () => ParameterDecorator = IdempotencyKey,
    ): unknown => {
      class Probe {
        handler(@decorator() key: string): string {
          return key;
        }
      }
      const args = Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        Probe,
        'handler',
      ) as Record<string, { factory: (d: unknown, c: unknown) => unknown }>;
      const { factory } = Object.values(args)[0];
      const context = {
        switchToHttp: () => ({ getRequest: () => ({ headers }) }),
      } as unknown as ExecutionContext;
      return factory(undefined, context);
    };

    it('accepts exactly 32 lowercase hex characters', () => {
      const key = '0123456789abcdef0123456789abcdef';
      expect(readKey({ 'idempotency-key': key })).toBe(key);
    });

    it('rejects a missing key with 400', () => {
      expect(() => readKey({})).toThrow(BadRequestException);
    });

    it('optional: a missing key is undefined, a valid one is returned', () => {
      const key = '0123456789abcdef0123456789abcdef';

      expect(readKey({}, OptionalIdempotencyKey)).toBeUndefined();
      expect(readKey({ 'idempotency-key': key }, OptionalIdempotencyKey)).toBe(
        key,
      );
    });

    it.each([
      ['empty', ''],
      ['uppercase', '0123456789ABCDEF0123456789ABCDEF'],
      ['31 characters', '0123456789abcdef0123456789abcde'],
      ['33 characters', '0123456789abcdef0123456789abcdef0'],
      ['not hex', '0123456789abcdef0123456789abcdeg'],
      [
        'repeated (joined by Fastify)',
        '0123456789abcdef0123456789abcdef, 0123456789abcdef0123456789abcdef',
      ],
    ])('rejects a %s key with 400, required or optional', (_name, value) => {
      for (const decorator of [IdempotencyKey, OptionalIdempotencyKey]) {
        expect(() => readKey({ 'idempotency-key': value }, decorator)).toThrow(
          BadRequestException,
        );
      }
    });
  });

  describe('confirmDeletion body', () => {
    const pipe = bodyPipeOf('confirmDeletion');
    const validate = (body: unknown) => pipe.transform(body, { type: 'body' });
    const token = `${accepted.challengeId}.${'a'.repeat(43)}`;

    it.each([
      ['the OTP form', { challengeId: accepted.challengeId, code: '012345' }],
      ['the magic link form', { token }],
    ])('accepts %s', async (_name, body) => {
      await expect(validate(body)).resolves.toEqual(body);
    });

    it.each([
      ['an empty body', {}],
      [
        'both forms',
        { challengeId: accepted.challengeId, code: '012345', token },
      ],
      ['token with code', { code: '012345', token }],
      ['challengeId without code', { challengeId: accepted.challengeId }],
      ['code without challengeId', { code: '012345' }],
      ['a 5-digit code', { challengeId: accepted.challengeId, code: '12345' }],
      ['a numeric code', { challengeId: accepted.challengeId, code: 123456 }],
      ['a non-UUID challengeId', { challengeId: 'abc', code: '123456' }],
      ['an empty token', { token: '' }],
      ['a token with bad characters', { token: 'a b' }],
      ['only an unknown field', { method: 'otp' }],
      ['a JSON array', [token]],
    ])('rejects %s with 400', async (_name, body) => {
      await expect(validate(body)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('strips an unknown field', async () => {
      await expect(validate({ token, method: 'otp' })).resolves.toEqual({
        token,
      });
    });
  });

  // Theory 1.5: a typo in a change must not look like success.
  it.each([
    ['startEmailChange', { newEmail: 'new@example.test' }],
    ['resendEmailChange', { challengeId: accepted.challengeId }],
    [
      'confirmEmailChange',
      { challengeId: accepted.challengeId, code: '012345' },
    ],
  ] as const)('%s still rejects an unknown field', async (method, body) => {
    const pipe = bodyPipeOf(method);

    await expect(pipe.transform(body, { type: 'body' })).resolves.toEqual(body);
    await expect(
      pipe.transform({ ...body, foo: 1 }, { type: 'body' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  describe('replacePhoto', () => {
    /** A request whose body is never reached in these tests. */
    const notMultipart = () => {
      const isMultipart = jest.fn().mockReturnValue(false);
      return {
        isMultipart,
        request: { isMultipart } as unknown as FastifyRequest,
      };
    };

    it('requires users@update on the route', () => {
      expect(
        Reflect.getMetadata(
          REQUIRED_PERMISSION_KEY,
          Reflect.get(UsersController.prototype, 'replacePhoto') as object,
        ),
      ).toEqual({ permission: 'users', action: 'update' });
    });

    it('checks ownership with users@update_any', async () => {
      const { request } = notMultipart();

      await expect(
        controller.replacePhoto(ALICE, BOB, request),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
      expect(assertOwnerOrAny).toHaveBeenCalledWith({
        actorUserId: ALICE,
        ownerId: BOB,
        permission: 'users',
        anyAction: 'update_any',
        operation: 'UsersController.replacePhoto',
      });
    });

    it('refuses before reading the upload', async () => {
      assertOwnerOrAny.mockRejectedValue(
        new ForbiddenException(apiError(ErrorCode.OWNERSHIP_DENIED, 'No')),
      );
      const { request, isMultipart } = notMultipart();

      await expect(
        controller.replacePhoto(ALICE, BOB, request),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(isMultipart).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
    });
  });

  describe('clearPhoto', () => {
    it('requires users@update and answers 204', () => {
      const method = Reflect.get(
        UsersController.prototype,
        'clearPhoto',
      ) as object;
      expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, method)).toEqual({
        permission: 'users',
        action: 'update',
      });
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, method)).toBe(204);
    });

    it('checks ownership with users@update_any, then clears', async () => {
      await expect(controller.clearPhoto(ALICE, BOB)).resolves.toBeUndefined();

      expect(assertOwnerOrAny).toHaveBeenCalledWith({
        actorUserId: ALICE,
        ownerId: BOB,
        permission: 'users',
        anyAction: 'update_any',
        operation: 'UsersController.clearPhoto',
      });
      expect(clearPhoto).toHaveBeenCalledWith(BOB);
    });

    it('refuses before any lookup', async () => {
      assertOwnerOrAny.mockRejectedValue(
        new ForbiddenException(apiError(ErrorCode.OWNERSHIP_DENIED, 'No')),
      );

      await expect(controller.clearPhoto(ALICE, BOB)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(clearPhoto).not.toHaveBeenCalled();
    });
  });
});
