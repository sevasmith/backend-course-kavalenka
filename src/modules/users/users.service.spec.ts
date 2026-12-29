import {
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { IsNull, QueryFailedError } from 'typeorm';
import { LoginChallenge } from '@/modules/auth/login-challenge.entity';
import {
  RbacManageInvariantError,
  RbacPolicyChangeService,
} from '@/modules/rbac/rbac-policy-change.service';
import { StorageCleanupJob } from '@/core/storage/storage-cleanup-job.entity';
import { DeletionChallengeService } from './deletion-challenge.service';
import { EmailChangeChallenge } from './email-change-challenge.entity';
import { User } from './user.entity';
import { UsersReadUnavailableError } from './users-read-audit';
import { UsersWriteAuditLogger } from './users-write-audit';
import {
  EmailTakenError,
  UserNotEditableError,
  UsersService,
} from './users.service';
import { UserStatus } from './user.types';

// The real decorator needs a DataSource; the rollback is a DB feature,
// covered by the e2e tests. Here: the order of steps and what is written.
jest.mock('typeorm-transactional', () => ({
  Transactional: () => () => undefined,
  // Read at import time by the RBAC services this file imports.
  IsolationLevel: { REPEATABLE_READ: 'REPEATABLE READ' },
}));

/** A write that didn't commit: a neutral 503, never the raw error (500). */
async function expectDatabase503(promise: Promise<unknown>): Promise<void> {
  const error: unknown = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ServiceUnavailableException);
  expect((error as ServiceUnavailableException).getResponse()).toEqual({
    code: 'service_unavailable',
    message: 'User data is temporarily unavailable',
  });
}

describe('UsersService', () => {
  let service: UsersService;
  let repository: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
    query: jest.Mock;
  };
  let policyChange: {
    lockPolicy: jest.Mock;
    assertOtherActiveRbacManager: jest.Mock;
  };
  let loginChallenges: { update: jest.Mock };
  let emailChallenges: { update: jest.Mock };
  let deletionChallenges: { consumeAllForUser: jest.Mock };
  let cleanupJobs: { insert: jest.Mock };
  let audit: { change: jest.Mock };
  const CLEANUP_JOB_ID = '7d3e9a10-2b4c-4f6e-8a1b-9c0d1e2f3a4b';

  const data = {
    email: 'user@example.com',
    passwordHash: 'hash',
    status: UserStatus.ACTIVE,
  };

  beforeEach(async () => {
    repository = {
      create: jest.fn((input: unknown) => input),
      save: jest.fn(),
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue(undefined),
    };
    policyChange = {
      lockPolicy: jest.fn().mockResolvedValue(undefined),
      assertOtherActiveRbacManager: jest.fn().mockResolvedValue(undefined),
    };
    loginChallenges = { update: jest.fn().mockResolvedValue(undefined) };
    emailChallenges = { update: jest.fn().mockResolvedValue(undefined) };
    deletionChallenges = {
      consumeAllForUser: jest.fn().mockResolvedValue(undefined),
    };
    cleanupJobs = {
      insert: jest
        .fn()
        .mockResolvedValue({ identifiers: [{ id: CLEANUP_JOB_ID }] }),
    };
    audit = { change: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: getRepositoryToken(User), useValue: repository },
        { provide: RbacPolicyChangeService, useValue: policyChange },
        {
          provide: getRepositoryToken(LoginChallenge),
          useValue: loginChallenges,
        },
        {
          provide: getRepositoryToken(EmailChangeChallenge),
          useValue: emailChallenges,
        },
        { provide: DeletionChallengeService, useValue: deletionChallenges },
        {
          provide: getRepositoryToken(StorageCleanupJob),
          useValue: cleanupJobs,
        },
        { provide: UsersWriteAuditLogger, useValue: audit },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('throws ConflictException on a unique violation', async () => {
    const driverError = Object.assign(new Error('duplicate key'), {
      code: '23505',
    });
    repository.save.mockRejectedValue(
      new QueryFailedError('INSERT ...', [], driverError),
    );

    await expect(service.createUser(data)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('rethrows other errors unchanged', async () => {
    const error = new Error('connection lost');
    repository.save.mockRejectedValue(error);

    await expect(service.createUser(data)).rejects.toBe(error);
  });

  it('finds a user by email without locking', async () => {
    await service.findByEmail('user@example.com');

    expect(repository.findOne).toHaveBeenCalledWith({
      where: { email: 'user@example.com' },
    });
  });

  it('finds a user by id and locks the row without blocking FK checks', async () => {
    await service.findByIdForUpdate('user-id');

    expect(repository.findOne).toHaveBeenCalledWith({
      where: { id: 'user-id' },
      lock: { mode: 'for_no_key_update' },
    });
  });

  it('reads only id and status by id, without a lock', async () => {
    await service.findStatusById('user-id');

    expect(repository.findOne).toHaveBeenCalledWith({
      where: { id: 'user-id' },
      select: { id: true, status: true },
    });
  });

  it('updates only the status', async () => {
    await service.updateStatus('user-id', UserStatus.ACTIVE);

    expect(repository.update).toHaveBeenCalledWith('user-id', {
      status: UserStatus.ACTIVE,
    });
  });

  describe('1.4 reads by id', () => {
    const id = '0b6f1c2e-6c1a-4d0e-9d3a-2f1e5b7a9c10';

    it('reads only the safe profile columns', async () => {
      await service.findProfileById(id);

      expect(repository.findOne).toHaveBeenCalledWith({
        where: { id },
        select: {
          id: true,
          email: true,
          displayName: true,
          photoKey: true,
          status: true,
          createdAt: true,
          updatedAt: true,
        },
      });
    });

    it('reads only id, status and photo key for the photo', async () => {
      await service.findPhotoRefById(id);

      expect(repository.findOne).toHaveBeenCalledWith({
        where: { id },
        select: { id: true, status: true, photoKey: true },
      });
    });

    it('checks existence by reading only the id', async () => {
      repository.findOne.mockResolvedValueOnce({ id });
      await expect(service.existsById(id)).resolves.toBe(true);

      expect(repository.findOne).toHaveBeenCalledWith({
        where: { id },
        select: { id: true },
      });

      repository.findOne.mockResolvedValueOnce(null);
      await expect(service.existsById(id)).resolves.toBe(false);
    });

    it.each([
      ['profile', (value: string) => service.findProfileById(value)],
      ['photo', (value: string) => service.findPhotoRefById(value)],
    ])(
      'returns null for a non-UUID id without a query (%s)',
      async (_name, read) => {
        await expect(read('abc')).resolves.toBeNull();

        expect(repository.findOne).not.toHaveBeenCalled();
      },
    );

    it('says a non-UUID id does not exist, without a query', async () => {
      await expect(service.existsById('abc')).resolves.toBe(false);

      expect(repository.findOne).not.toHaveBeenCalled();
    });

    it.each([
      ['profile', (value: string) => service.findProfileById(value)],
      ['photo', (value: string) => service.findPhotoRefById(value)],
      ['lookup', (value: string) => service.existsById(value)],
    ])('turns a database failure into 503 (%s)', async (_name, read) => {
      repository.findOne.mockRejectedValue(new Error('connection lost'));

      const error: unknown = await read(id).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect((error as ServiceUnavailableException).getResponse()).toEqual(
        expect.objectContaining({ code: 'service_unavailable' }),
      );
      // The audit line says which dependency failed.
      expect((error as UsersReadUnavailableError).reason).toBe('database');
    });
  });

  describe('updateProfile', () => {
    const id = '0b6f1c2e-6c1a-4d0e-9d3a-2f1e5b7a9c10';
    const createdAt = new Date('2026-01-01T00:00:00Z');
    const oldUpdatedAt = new Date('2026-02-01T00:00:00Z');
    const newUpdatedAt = new Date('2026-03-01T00:00:00Z');

    const storedUser = (overrides: Partial<User> = {}): User => ({
      id,
      email: 'ann@example.com',
      passwordHash: 'hash',
      displayName: 'Ann',
      photoKey: null,
      status: UserStatus.ACTIVE,
      createdAt,
      updatedAt: oldUpdatedAt,
      ...overrides,
    });

    /**
     * First `findOne` is the locked read, the second the re-read. The re-read
     * keeps `passwordHash`, so the tests prove the service drops it.
     */
    const givenUser = (user: User | null) => {
      repository.findOne.mockResolvedValueOnce(user);
      if (user) {
        repository.findOne.mockResolvedValueOnce({
          ...user,
          updatedAt: newUpdatedAt,
        });
      }
    };

    /** The order of the calls that matter, across all mocks. */
    const callOrder = () =>
      [
        ['lockPolicy', policyChange.lockPolicy],
        ['lockUser', repository.findOne],
        ['assertManager', policyChange.assertOtherActiveRbacManager],
        ['update', repository.update],
      ]
        .flatMap(([name, mock]) =>
          (mock as jest.Mock).mock.invocationCallOrder.map(
            (order) => [order, name] as const,
          ),
        )
        .sort(([a], [b]) => a - b)
        .map(([, name]) => name);

    it('returns 404 for a non-UUID id without a query', async () => {
      await expect(
        service.updateProfile('abc', { displayName: 'Bob' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.findOne).not.toHaveBeenCalled();
    });

    it('locks the user row and returns 404 when it is missing', async () => {
      givenUser(null);

      await expect(
        service.updateProfile(id, { displayName: 'Bob' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.findOne).toHaveBeenCalledWith({
        where: { id },
        lock: { mode: 'for_no_key_update' },
      });
    });

    it.each([UserStatus.PENDING, UserStatus.DELETING, UserStatus.DELETED])(
      'returns 409 for a %s target without writing',
      async (status) => {
        givenUser(storedUser({ status }));

        await expect(
          service.updateProfile(id, { displayName: 'Bob' }),
        ).rejects.toBeInstanceOf(UserNotEditableError);
        expect(repository.update).not.toHaveBeenCalled();
      },
    );

    it('updates a blocked user (an admin can still edit them)', async () => {
      givenUser(storedUser({ status: UserStatus.BLOCKED }));

      await service.updateProfile(id, { displayName: 'Bob' });

      expect(repository.update).toHaveBeenCalledWith(id, {
        displayName: 'Bob',
      });
    });

    it('updates only the sent fields and returns the re-read profile', async () => {
      givenUser(storedUser());

      const profile = await service.updateProfile(id, { displayName: 'Bob' });

      expect(repository.update).toHaveBeenCalledWith(id, {
        displayName: 'Bob',
      });
      expect(profile).toEqual({
        id,
        email: 'ann@example.com',
        displayName: 'Ann',
        photoKey: null,
        status: UserStatus.ACTIVE,
        createdAt,
        updatedAt: newUpdatedAt,
      });
      expect(profile).not.toHaveProperty('passwordHash');
    });

    it('clears the name with null', async () => {
      givenUser(storedUser());

      await service.updateProfile(id, { displayName: null });

      expect(repository.update).toHaveBeenCalledWith(id, {
        displayName: null,
      });
    });

    it('writes only the fields whose value changes', async () => {
      givenUser(storedUser());

      await service.updateProfile(id, {
        displayName: 'Ann',
        email: 'new@example.com',
      });

      expect(repository.update).toHaveBeenCalledWith(id, {
        email: 'new@example.com',
      });
    });

    it('is a no-op when every value already matches: no UPDATE, same updatedAt', async () => {
      givenUser(storedUser());

      const profile = await service.updateProfile(id, {
        displayName: 'Ann',
        email: 'ann@example.com',
        status: UserStatus.ACTIVE,
      });

      expect(repository.update).not.toHaveBeenCalled();
      expect(emailChallenges.update).not.toHaveBeenCalled();
      expect(profile.updatedAt).toBe(oldUpdatedAt);
      // Nothing changed, so no transition is logged.
      expect(audit.change).not.toHaveBeenCalled();
      expect(profile).not.toHaveProperty('passwordHash');
    });

    it('turns a taken email into 409', async () => {
      givenUser(storedUser());
      const driverError = Object.assign(new Error('duplicate key'), {
        code: '23505',
      });
      repository.update.mockRejectedValue(
        new QueryFailedError('UPDATE ...', [], driverError),
      );

      await expect(
        service.updateProfile(id, { email: 'taken@example.com' }),
      ).rejects.toBeInstanceOf(EmailTakenError);
      expect(emailChallenges.update).not.toHaveBeenCalled();
    });

    it('answers 503 service_unavailable for any other database error', async () => {
      givenUser(storedUser());
      repository.update.mockRejectedValue(new Error('connection lost'));

      await expectDatabase503(
        service.updateProfile(id, { displayName: 'Bob' }),
      );
    });

    it('answers 503 when even the lock read fails', async () => {
      repository.findOne.mockRejectedValue(new Error('connection refused'));

      await expectDatabase503(
        service.updateProfile(id, { displayName: 'Bob' }),
      );
    });

    it('passes decided answers (404) through unchanged', async () => {
      repository.findOne.mockResolvedValueOnce(null);

      await expect(
        service.updateProfile(id, { displayName: 'Bob' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('consumes the email challenge as admin_override on a direct email change', async () => {
      givenUser(storedUser());

      await service.updateProfile(id, { email: 'new@example.com' });

      expect(emailChallenges.update).toHaveBeenCalledWith(
        { userId: id, consumedAt: IsNull() },
        {
          consumedAt: expect.any(Date) as Date,
          consumedReason: 'admin_override',
        },
      );
      expect(loginChallenges.update).not.toHaveBeenCalled();
    });

    describe('status', () => {
      it('logs the active -> blocked transition after the commit', async () => {
        givenUser(storedUser());

        await service.updateProfile(id, { status: UserStatus.BLOCKED });

        expect(audit.change).toHaveBeenCalledWith({
          event: 'status_changed',
          targetUserId: id,
          from: 'active',
          to: 'blocked',
        });
      });

      it('logs the blocked -> active transition', async () => {
        givenUser(storedUser({ status: UserStatus.BLOCKED }));

        await service.updateProfile(id, { status: UserStatus.ACTIVE });

        expect(audit.change).toHaveBeenCalledWith(
          expect.objectContaining({ from: 'blocked', to: 'active' }),
        );
      });

      it('logs no transition when the change is refused', async () => {
        givenUser(storedUser());
        policyChange.assertOtherActiveRbacManager.mockRejectedValue(
          new Error('refused'),
        );

        await service
          .updateProfile(id, { status: UserStatus.BLOCKED })
          .catch(() => undefined);

        expect(audit.change).not.toHaveBeenCalled();
      });

      it('logs no transition for a name-only change', async () => {
        givenUser(storedUser());

        await service.updateProfile(id, { displayName: 'Bob' });

        expect(audit.change).not.toHaveBeenCalled();
      });

      it('blocking: RBAC lock, then user lock, then the rule, then the UPDATE', async () => {
        givenUser(storedUser());

        await service.updateProfile(id, { status: UserStatus.BLOCKED });

        expect(callOrder()).toEqual([
          'lockPolicy',
          'lockUser',
          'assertManager',
          'update',
          'lockUser', // the re-read
        ]);
        expect(policyChange.assertOtherActiveRbacManager).toHaveBeenCalledWith(
          id,
        );
      });

      it('blocking consumes login, email and deletion challenges as user_inactive', async () => {
        givenUser(storedUser());

        await service.updateProfile(id, { status: UserStatus.BLOCKED });

        const unconsumed = { userId: id, consumedAt: IsNull() };
        const consumed = {
          consumedAt: expect.any(Date) as Date,
          consumedReason: 'user_inactive',
        };
        expect(loginChallenges.update).toHaveBeenCalledWith(
          unconsumed,
          consumed,
        );
        expect(emailChallenges.update).toHaveBeenCalledWith(
          unconsumed,
          consumed,
        );
        expect(deletionChallenges.consumeAllForUser).toHaveBeenCalledWith(
          id,
          'user_inactive',
        );
      });

      it('leaves the deletion challenge to the caller of consumeChallengesOfInactiveUser', async () => {
        // Account deletion calls it too and closes that one as `job_exists`.
        await service.consumeChallengesOfInactiveUser(id);

        expect(loginChallenges.update).toHaveBeenCalled();
        expect(deletionChallenges.consumeAllForUser).not.toHaveBeenCalled();
      });

      it('blocking the last active rbac@manage holder: 409, nothing written', async () => {
        givenUser(storedUser());
        policyChange.assertOtherActiveRbacManager.mockRejectedValue(
          new RbacManageInvariantError(),
        );

        await expect(
          service.updateProfile(id, { status: UserStatus.BLOCKED }),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(repository.update).not.toHaveBeenCalled();
        expect(loginChallenges.update).not.toHaveBeenCalled();
        expect(emailChallenges.update).not.toHaveBeenCalled();
        expect(deletionChallenges.consumeAllForUser).not.toHaveBeenCalled();
      });

      it('blocking an already blocked user: lock taken, but no rule check and no write', async () => {
        givenUser(storedUser({ status: UserStatus.BLOCKED }));

        await service.updateProfile(id, { status: UserStatus.BLOCKED });

        expect(policyChange.lockPolicy).toHaveBeenCalled();
        expect(
          policyChange.assertOtherActiveRbacManager,
        ).not.toHaveBeenCalled();
        expect(repository.update).not.toHaveBeenCalled();
      });

      it('unblocking needs neither the RBAC lock nor the rule', async () => {
        givenUser(storedUser({ status: UserStatus.BLOCKED }));

        await service.updateProfile(id, { status: UserStatus.ACTIVE });

        expect(policyChange.lockPolicy).not.toHaveBeenCalled();
        expect(
          policyChange.assertOtherActiveRbacManager,
        ).not.toHaveBeenCalled();
        expect(repository.update).toHaveBeenCalledWith(id, {
          status: UserStatus.ACTIVE,
        });
        expect(loginChallenges.update).not.toHaveBeenCalled();
        expect(deletionChallenges.consumeAllForUser).not.toHaveBeenCalled();
      });

      it('a name change alone takes no RBAC lock', async () => {
        givenUser(storedUser());

        await service.updateProfile(id, { displayName: 'Bob' });

        expect(policyChange.lockPolicy).not.toHaveBeenCalled();
        expect(deletionChallenges.consumeAllForUser).not.toHaveBeenCalled();
      });

      it('email change and blocking together: the email challenge keeps admin_override', async () => {
        givenUser(storedUser());

        await service.updateProfile(id, {
          email: 'new@example.com',
          status: UserStatus.BLOCKED,
        });

        expect(repository.update).toHaveBeenCalledTimes(1);
        expect(repository.update).toHaveBeenCalledWith(id, {
          email: 'new@example.com',
          status: UserStatus.BLOCKED,
        });
        const reasons = emailChallenges.update.mock.calls.map(
          ([, values]) => (values as { consumedReason: string }).consumedReason,
        );
        expect(reasons).toEqual(['admin_override', 'user_inactive']);
      });
    });
  });

  describe('changeEmailOrConflict', () => {
    const id = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
    const sql = () => repository.query.mock.calls.map(([q]) => q as string);

    it('updates under a savepoint, releases it and returns the profile', async () => {
      repository.findOne.mockResolvedValue({
        id,
        email: 'new@example.com',
        displayName: null,
        photoKey: null,
        status: UserStatus.ACTIVE,
        createdAt: new Date(),
        updatedAt: new Date(),
        passwordHash: undefined,
      });

      const profile = await service.changeEmailOrConflict(
        id,
        'new@example.com',
      );

      expect(repository.update).toHaveBeenCalledWith(id, {
        email: 'new@example.com',
      });
      expect(sql()).toEqual([
        'SAVEPOINT email_change_update',
        'RELEASE SAVEPOINT email_change_update',
      ]);
      expect(profile).toMatchObject({ id, email: 'new@example.com' });
      expect(profile).not.toHaveProperty('passwordHash');
    });

    it('on a unique violation rolls back to the savepoint and returns null', async () => {
      const driverError = Object.assign(new Error('duplicate key'), {
        code: '23505',
      });
      repository.update.mockRejectedValue(
        new QueryFailedError('UPDATE ...', [], driverError),
      );

      await expect(
        service.changeEmailOrConflict(id, 'taken@example.com'),
      ).resolves.toBeNull();
      expect(sql()).toEqual([
        'SAVEPOINT email_change_update',
        'ROLLBACK TO SAVEPOINT email_change_update',
      ]);
    });

    it('lets any other error through (the whole transaction rolls back)', async () => {
      const failure = new Error('connection lost');
      repository.update.mockRejectedValue(failure);

      await expect(
        service.changeEmailOrConflict(id, 'new@example.com'),
      ).rejects.toBe(failure);
    });
  });

  describe('replacePhoto', () => {
    const id = '0b6f1c2e-6c1a-4d0e-9d3a-2f1e5b7a9c10';
    const newKey = 'avatars/new.webp';

    const storedUser = (overrides: Partial<User> = {}): User => ({
      id,
      email: 'ann@example.com',
      passwordHash: 'hash',
      displayName: 'Ann',
      photoKey: 'avatars/old.webp',
      status: UserStatus.ACTIVE,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-02-01T00:00:00Z'),
      ...overrides,
    });

    /** First `findOne` is the locked read, the second the re-read. */
    const givenUser = (user: User | null) => {
      repository.findOne.mockResolvedValueOnce(user);
      if (user) {
        repository.findOne.mockResolvedValueOnce({
          ...user,
          photoKey: newKey,
          updatedAt: new Date('2026-03-01T00:00:00Z'),
        });
      }
    };

    it('answers 503 service_unavailable when the database fails', async () => {
      givenUser(storedUser());
      cleanupJobs.insert.mockRejectedValue(new Error('connection lost'));

      await expectDatabase503(service.replacePhoto(id, newKey));
    });

    it('locks the user, switches photo_key and queues the old object', async () => {
      givenUser(storedUser());

      const result = await service.replacePhoto(id, newKey);

      expect(repository.findOne).toHaveBeenNthCalledWith(1, {
        where: { id },
        lock: { mode: 'for_no_key_update' },
      });
      expect(repository.update).toHaveBeenCalledWith(id, {
        photoKey: newKey,
      });
      expect(cleanupJobs.insert).toHaveBeenCalledWith({
        objectKey: 'avatars/old.webp',
        reason: 'photo_replaced',
      });
      expect(result).toEqual({
        id,
        email: 'ann@example.com',
        displayName: 'Ann',
        photoKey: newKey,
        status: UserStatus.ACTIVE,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-03-01T00:00:00Z'),
      });
      expect(result).not.toHaveProperty('passwordHash');
    });

    it('logs photo_replaced with the cleanup job id, never the key', async () => {
      givenUser(storedUser());

      await service.replacePhoto(id, newKey);

      expect(audit.change).toHaveBeenCalledWith({
        event: 'photo_replaced',
        targetUserId: id,
        cleanupJobId: CLEANUP_JOB_ID,
      });
    });

    it('logs photo_uploaded without a cleanup job for a first photo', async () => {
      givenUser(storedUser({ photoKey: null }));

      await service.replacePhoto(id, newKey);

      expect(audit.change).toHaveBeenCalledWith({
        event: 'photo_uploaded',
        targetUserId: id,
        cleanupJobId: undefined,
      });
    });

    it('logs nothing when the transaction fails', async () => {
      givenUser(storedUser());
      cleanupJobs.insert.mockRejectedValue(new Error('connection lost'));

      await service.replacePhoto(id, newKey).catch(() => undefined);

      expect(audit.change).not.toHaveBeenCalled();
    });

    it('creates no cleanup job when there was no photo', async () => {
      givenUser(storedUser({ photoKey: null }));

      await service.replacePhoto(id, newKey);

      expect(repository.update).toHaveBeenCalled();
      expect(cleanupJobs.insert).not.toHaveBeenCalled();
    });

    it('is 404 for a missing user, and for a non-UUID without a query', async () => {
      givenUser(null);
      await expect(service.replacePhoto(id, newKey)).rejects.toBeInstanceOf(
        NotFoundException,
      );

      repository.findOne.mockClear();
      await expect(
        service.replacePhoto('not-a-uuid', newKey),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.findOne).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
    });

    it.each([UserStatus.PENDING, UserStatus.DELETING, UserStatus.DELETED])(
      'is 409 for a %s user and changes nothing',
      async (status) => {
        givenUser(storedUser({ status }));

        await expect(service.replacePhoto(id, newKey)).rejects.toBeInstanceOf(
          UserNotEditableError,
        );
        expect(repository.update).not.toHaveBeenCalled();
        expect(cleanupJobs.insert).not.toHaveBeenCalled();
      },
    );

    it('allows a blocked user (an admin may change their photo)', async () => {
      givenUser(storedUser({ status: UserStatus.BLOCKED }));

      await expect(service.replacePhoto(id, newKey)).resolves.toBeDefined();
    });
  });

  describe('clearPhoto', () => {
    const id = '0b6f1c2e-6c1a-4d0e-9d3a-2f1e5b7a9c10';

    const storedUser = (overrides: Partial<User> = {}): User => ({
      id,
      email: 'ann@example.com',
      passwordHash: 'hash',
      displayName: 'Ann',
      photoKey: 'avatars/old.webp',
      status: UserStatus.ACTIVE,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-02-01T00:00:00Z'),
      ...overrides,
    });

    it('answers 503 service_unavailable when the database fails', async () => {
      repository.findOne.mockRejectedValue(new Error('connection lost'));

      await expectDatabase503(service.clearPhoto(id));
    });

    it('locks the user, clears photo_key and queues the object', async () => {
      repository.findOne.mockResolvedValueOnce(storedUser());

      await service.clearPhoto(id);

      expect(repository.findOne).toHaveBeenCalledWith({
        where: { id },
        lock: { mode: 'for_no_key_update' },
      });
      expect(repository.update).toHaveBeenCalledWith(id, { photoKey: null });
      expect(cleanupJobs.insert).toHaveBeenCalledWith({
        objectKey: 'avatars/old.webp',
        reason: 'photo_cleared',
      });
    });

    it('logs photo_cleared with the cleanup job id', async () => {
      repository.findOne.mockResolvedValueOnce(storedUser());

      await service.clearPhoto(id);

      expect(audit.change).toHaveBeenCalledWith({
        event: 'photo_cleared',
        targetUserId: id,
        cleanupJobId: CLEANUP_JOB_ID,
      });
    });

    it('changes nothing when there is no photo (updatedAt stays)', async () => {
      repository.findOne.mockResolvedValueOnce(storedUser({ photoKey: null }));

      await expect(service.clearPhoto(id)).resolves.toBeUndefined();
      expect(repository.update).not.toHaveBeenCalled();
      expect(cleanupJobs.insert).not.toHaveBeenCalled();
      expect(audit.change).not.toHaveBeenCalled();
    });

    it('is 404 for a missing user, and for a non-UUID without a query', async () => {
      repository.findOne.mockResolvedValueOnce(null);
      await expect(service.clearPhoto(id)).rejects.toBeInstanceOf(
        NotFoundException,
      );

      repository.findOne.mockClear();
      await expect(service.clearPhoto('not-a-uuid')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(repository.findOne).not.toHaveBeenCalled();
    });

    it.each([UserStatus.PENDING, UserStatus.DELETING, UserStatus.DELETED])(
      'is 409 for a %s user, even without a photo',
      async (status) => {
        repository.findOne.mockResolvedValueOnce(
          storedUser({ status, photoKey: null }),
        );

        await expect(service.clearPhoto(id)).rejects.toBeInstanceOf(
          UserNotEditableError,
        );
        expect(repository.update).not.toHaveBeenCalled();
      },
    );
  });
});
