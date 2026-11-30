import {
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { RbacOwnershipService } from '@/modules/rbac/rbac-ownership.service';
import { RbacPolicyUnavailableError } from '@/modules/rbac/rbac-policy-snapshot.service';
import { REQUIRED_PERMISSION_KEY } from '@/modules/rbac/rbac.decorators';
import { UserProfileSource } from './dto/user-profile.dto';
import { UserStatus } from './user.types';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

describe('UsersController', () => {
  const BASE_URL = 'https://api.example.test';
  const ALICE = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
  const BOB = '1c7a4d2f-8e3b-4d6c-af90-2b3c4d5e6f70';

  let assertOwnerOrAny: jest.Mock;
  let findProfileById: jest.Mock;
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

  beforeEach(() => {
    assertOwnerOrAny = jest.fn().mockResolvedValue(undefined);
    findProfileById = jest.fn().mockResolvedValue(profile);
    controller = new UsersController(
      { findProfileById } as unknown as UsersService,
      { assertOwnerOrAny } as unknown as RbacOwnershipService,
      { get: () => BASE_URL } as unknown as ConfigService,
    );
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
});
