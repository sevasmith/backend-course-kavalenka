import { HttpException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';

import { UserDataEraserRegistry } from '@/core/erasure/user-data-eraser.registry';
import {
  RbacManageInvariantError,
  RbacPolicyChangeService,
} from '@/modules/rbac/rbac-policy-change.service';
import { UserRole } from '@/modules/rbac/user-role.entity';
import {
  DeletionAcceptanceService,
  generateTombstoneEmail,
} from './deletion-acceptance.service';
import { DeletionAuditLogger } from './deletion-audit';
import { DeletionChallengeService } from './deletion-challenge.service';
import { DeletionJob } from './deletion-job.entity';
import { UserStatus } from './user.types';
import { UsersService } from './users.service';

// Run the transactional method directly: the transaction itself (rollback,
// joining the caller's one) is covered by e2e tests.
jest.mock('typeorm-transactional', () => ({
  Transactional: () => () => undefined,
  IsolationLevel: { REPEATABLE_READ: 'REPEATABLE READ' },
}));

const TOMBSTONE = /^deleted\.[0-9a-f]{32}@example\.invalid$/;

describe('generateTombstoneEmail', () => {
  it('is deleted.<32 hex>@example.invalid and random', () => {
    const first = generateTombstoneEmail();

    expect(first).toMatch(TOMBSTONE);
    expect(generateTombstoneEmail()).not.toBe(first);
  });
});

describe('DeletionAcceptanceService', () => {
  const userId = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
  const jobId = '0123456789abcdef0123456789abcdef';

  let service: DeletionAcceptanceService;
  let calls: string[];
  let record: jest.Mock;
  let usersService: {
    findByIdForUpdate: jest.Mock;
    updateStatus: jest.Mock;
    consumeChallengesOfInactiveUser: jest.Mock;
  };
  let policyChange: {
    lockPolicy: jest.Mock;
    assertOtherActiveRbacManager: jest.Mock;
    bumpVersionLocked: jest.Mock;
  };
  let challengeService: { consumeAllForUser: jest.Mock };
  let jobsRepository: {
    findOne: jest.Mock;
    create: jest.Mock;
    insert: jest.Mock;
    update: jest.Mock;
  };
  let userRolesRepository: { delete: jest.Mock };
  let erasers: { missingRequired: jest.Mock };

  /** A mock that records its name in `calls`, for the order of steps. */
  const step = (name: string, value?: unknown) =>
    jest.fn().mockImplementation(() => {
      calls.push(name);
      return Promise.resolve(value);
    });

  const userWithStatus = (status: UserStatus) =>
    usersService.findByIdForUpdate.mockResolvedValue({ id: userId, status });

  const noWrites = () => {
    expect(jobsRepository.insert).not.toHaveBeenCalled();
    expect(usersService.updateStatus).not.toHaveBeenCalled();
    expect(userRolesRepository.delete).not.toHaveBeenCalled();
    expect(policyChange.bumpVersionLocked).not.toHaveBeenCalled();
    expect(usersService.consumeChallengesOfInactiveUser).not.toHaveBeenCalled();
    expect(challengeService.consumeAllForUser).not.toHaveBeenCalled();
  };

  const statusOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (error instanceof HttpException) {
        return error.getStatus();
      }
      throw error;
    }
    throw new Error('Expected an HttpException');
  };

  beforeEach(async () => {
    calls = [];
    usersService = {
      findByIdForUpdate: step('lock user', {
        id: userId,
        status: UserStatus.ACTIVE,
      }),
      updateStatus: step('set deleting'),
      consumeChallengesOfInactiveUser: step('consume login/email'),
    };
    policyChange = {
      lockPolicy: step('lock policy'),
      assertOtherActiveRbacManager: step('check rbac@manage'),
      bumpVersionLocked: step('bump version', 8),
    };
    challengeService = { consumeAllForUser: step('consume deletion') };
    jobsRepository = {
      findOne: step('lock job', null),
      create: jest.fn((input: object) => ({ ...input })),
      insert: step('insert job'),
      update: jest.fn().mockResolvedValue(undefined),
    };
    userRolesRepository = { delete: step('delete roles') };
    erasers = { missingRequired: jest.fn().mockReturnValue([]) };
    record = jest.fn();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeletionAcceptanceService,
        { provide: UsersService, useValue: usersService },
        { provide: RbacPolicyChangeService, useValue: policyChange },
        { provide: DeletionChallengeService, useValue: challengeService },
        { provide: getRepositoryToken(DeletionJob), useValue: jobsRepository },
        {
          provide: getRepositoryToken(UserRole),
          useValue: userRolesRepository,
        },
        { provide: UserDataEraserRegistry, useValue: erasers },
        { provide: DeletionAuditLogger, useValue: { record } },
      ],
    }).compile();

    service = module.get(DeletionAcceptanceService);
  });

  it('locks policy → user → job, checks, then writes', async () => {
    await service.accept(userId, jobId);

    expect(calls).toEqual([
      'lock policy',
      'lock user',
      'lock job',
      'check rbac@manage',
      'insert job',
      'set deleting',
      'delete roles',
      'bump version',
      'consume login/email',
      'consume deletion',
    ]);
    expect(jobsRepository.findOne).toHaveBeenCalledWith({
      where: { userId },
      lock: { mode: 'pessimistic_write' },
    });
  });

  it('creates a queued job with the key as id and a random tombstone', async () => {
    const before = Date.now();
    const { job, created } = await service.accept(userId, jobId);

    expect(created).toBe(true);
    expect(jobsRepository.insert).toHaveBeenCalledWith(job);
    expect(job).toMatchObject({
      id: jobId,
      userId,
      status: 'queued',
      attempts: 0,
      leaseUntil: null,
      lastErrorCode: null,
      finishedAt: null,
    });
    expect(job.tombstoneEmail).toMatch(TOMBSTONE);
    expect(job.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(job.nextAttemptAt!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('sets deleting, removes roles, bumps the version, consumes challenges', async () => {
    await service.accept(userId, jobId);

    expect(usersService.updateStatus).toHaveBeenCalledWith(
      userId,
      UserStatus.DELETING,
    );
    expect(userRolesRepository.delete).toHaveBeenCalledWith({ userId });
    expect(policyChange.bumpVersionLocked).toHaveBeenCalledTimes(1);
    expect(usersService.consumeChallengesOfInactiveUser).toHaveBeenCalledWith(
      userId,
    );
    expect(challengeService.consumeAllForUser).toHaveBeenCalledWith(
      userId,
      'job_exists',
    );
  });

  it('checks rbac@manage for a blocked user', async () => {
    userWithStatus(UserStatus.BLOCKED);

    await service.accept(userId, jobId);

    expect(policyChange.assertOtherActiveRbacManager).toHaveBeenCalledWith(
      userId,
    );
  });

  it('accepts a pending user without the rbac@manage check', async () => {
    userWithStatus(UserStatus.PENDING);

    await expect(service.accept(userId, jobId)).resolves.toMatchObject({
      created: true,
    });
    expect(policyChange.assertOtherActiveRbacManager).not.toHaveBeenCalled();
  });

  it('rejects the last active rbac@manage holder with 409 and no writes', async () => {
    policyChange.assertOtherActiveRbacManager.mockRejectedValue(
      new RbacManageInvariantError(),
    );

    expect(await statusOf(service.accept(userId, jobId))).toBe(409);
    noWrites();
  });

  it.each([
    ['setting deleting', () => usersService.updateStatus],
    ['deleting the roles', () => userRolesRepository.delete],
    ['bumping the RBAC version', () => policyChange.bumpVersionLocked],
  ])(
    'a failure while %s is rethrown and the later steps do not run (the rollback itself: @Transactional, e2e 409 test)',
    async (_step, failing) => {
      const error = new Error('connection lost');
      failing().mockRejectedValue(error);

      await expect(service.accept(userId, jobId)).rejects.toBe(error);
      // Nothing after the failed step runs; the challenges stay open.
      expect(challengeService.consumeAllForUser).not.toHaveBeenCalled();
      expect(
        usersService.consumeChallengesOfInactiveUser,
      ).not.toHaveBeenCalled();
    },
  );

  it('returns the existing job without changes', async () => {
    const existing = { id: 'f'.repeat(32), userId, status: 'running' };
    jobsRepository.findOne.mockResolvedValue(existing);

    await expect(service.accept(userId, jobId)).resolves.toEqual({
      job: existing,
      created: false,
    });
    expect(policyChange.assertOtherActiveRbacManager).not.toHaveBeenCalled();
    noWrites();
  });

  it('returns the existing job even when the user is already deleting', async () => {
    userWithStatus(UserStatus.DELETING);
    const existing = { id: jobId, userId, status: 'queued' };
    jobsRepository.findOne.mockResolvedValue(existing);

    await expect(service.accept(userId, jobId)).resolves.toEqual({
      job: existing,
      created: false,
    });
  });

  it('answers 404 for a missing user before locking a job', async () => {
    usersService.findByIdForUpdate.mockResolvedValue(null);

    expect(await statusOf(service.accept(userId, jobId))).toBe(404);
    expect(jobsRepository.findOne).not.toHaveBeenCalled();
    noWrites();
  });

  it.each([UserStatus.DELETING, UserStatus.DELETED])(
    'answers 503 for %s without a job',
    async (status) => {
      userWithStatus(status);

      expect(await statusOf(service.accept(userId, jobId))).toBe(503);
      noWrites();
      expect(record).toHaveBeenCalledWith('consistency_violation', {
        code: 'user_without_job',
      });
    },
  );

  it('answers 409 when the key is already another user’s job id', async () => {
    jobsRepository.insert.mockRejectedValue(
      new QueryFailedError(
        'INSERT',
        [],
        Object.assign(new Error('dup'), {
          code: '23505',
        }),
      ),
    );

    expect(await statusOf(service.accept(userId, jobId))).toBe(409);
    expect(usersService.updateStatus).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith('key_conflict');
  });

  it('passes other database errors through (the caller maps them to 503)', async () => {
    const error = new Error('connection lost');
    jobsRepository.insert.mockRejectedValue(error);

    await expect(service.accept(userId, jobId)).rejects.toBe(error);
  });

  it('answers 503 when a required eraser is missing, before any write', async () => {
    erasers.missingRequired.mockReturnValue(['profile-photo']);

    const error = await service.accept(userId, jobId).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(503);
    expect((error as HttpException).getResponse()).toMatchObject({
      code: 'service_unavailable',
    });
    expect(
      JSON.stringify((error as HttpException).getResponse()),
    ).not.toContain('profile-photo');
    noWrites();
  });

  it('still returns an existing job when an eraser is missing (already accepted)', async () => {
    erasers.missingRequired.mockReturnValue(['profile-photo']);
    const existing = { id: jobId, userId, status: 'running' };
    jobsRepository.findOne.mockResolvedValue(existing);

    await expect(service.accept(userId, jobId)).resolves.toEqual({
      job: existing,
      created: false,
    });
  });

  describe('acceptByAdmin', () => {
    const otherUserId = '1c7a4d2f-8e3b-4d6c-af90-2b3c4d5e6f70';

    /** First `findOne`: the job by key; second: the user's job, locked. */
    const jobs = (byKey: object | null, ofUser: object | null) =>
      jobsRepository.findOne
        .mockResolvedValueOnce(byKey)
        .mockResolvedValueOnce(ofUser);

    it('creates the job like accept() when the key and user are new', async () => {
      jobs(null, null);

      const job = await service.acceptByAdmin(userId, jobId);

      expect(job).toMatchObject({ id: jobId, status: 'queued' });
      expect(jobsRepository.findOne).toHaveBeenNthCalledWith(1, {
        where: { id: jobId },
      });
      expect(usersService.updateStatus).toHaveBeenCalledWith(
        userId,
        UserStatus.DELETING,
      );
      expect(record.mock.calls).toEqual([
        ['admin_accepted', { code: 'created' }],
        ['user_deleting'],
      ]);
      // Never the key, the user id or the tombstone.
      const logged = JSON.stringify(record.mock.calls);
      expect(logged).not.toContain(jobId);
      expect(logged).not.toContain(userId);
      expect(logged).not.toContain('example.invalid');
    });

    it('audits the same key again as an idempotent repeat', async () => {
      const existing = { id: jobId, userId, status: 'running' };
      jobs(existing, existing);

      await service.acceptByAdmin(userId, jobId);

      expect(record.mock.calls).toEqual([['idempotent_repeat']]);
    });

    it("answers 409 for a key of another user's job, before any lock", async () => {
      jobs({ id: jobId, userId: otherUserId, status: 'queued' }, null);

      expect(await statusOf(service.acceptByAdmin(userId, jobId))).toBe(409);
      expect(policyChange.lockPolicy).not.toHaveBeenCalled();
      noWrites();
      expect(record.mock.calls).toEqual([['key_conflict']]);
    });

    it('returns an existing running job unchanged (another key too)', async () => {
      const existing = { id: 'f'.repeat(32), userId, status: 'running' };
      jobs(null, existing);

      await expect(service.acceptByAdmin(userId, jobId)).resolves.toBe(
        existing,
      );
      expect(jobsRepository.update).not.toHaveBeenCalled();
      noWrites();
      expect(record.mock.calls).toEqual([
        ['admin_accepted', { code: 'job_exists' }],
      ]);
    });

    it('queues a failed job again: same id and tombstone, counters reset', async () => {
      const failed = {
        id: jobId,
        userId,
        status: 'failed',
        tombstoneEmail: 'deleted.' + 'a'.repeat(32) + '@example.invalid',
        attempts: 5,
        leaseUntil: new Date(),
        nextAttemptAt: new Date(0),
        lastErrorCode: 'storage_unavailable',
        finishedAt: new Date(),
      };
      jobs(failed, failed);
      const before = Date.now();

      const job = await service.acceptByAdmin(userId, jobId);

      expect(job).toMatchObject({
        id: jobId,
        tombstoneEmail: failed.tombstoneEmail,
        status: 'queued',
        attempts: 0,
        leaseUntil: null,
        lastErrorCode: null,
        finishedAt: null,
      });
      expect(job.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(jobsRepository.update).toHaveBeenCalledWith(
        { id: jobId },
        expect.objectContaining({ status: 'queued', attempts: 0 }),
      );
      noWrites();
      expect(record.mock.calls).toEqual([['admin_retry']]);
    });

    it('refuses to queue a failed job again with 503 while an eraser is missing', async () => {
      erasers.missingRequired.mockReturnValue(['profile-photo']);
      jobs(null, { id: jobId, userId, status: 'failed' });

      expect(await statusOf(service.acceptByAdmin(userId, jobId))).toBe(503);
      expect(jobsRepository.update).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    });

    it('passes 404 through for a missing target', async () => {
      jobs(null, null);
      usersService.findByIdForUpdate.mockResolvedValue(null);

      expect(await statusOf(service.acceptByAdmin(userId, jobId))).toBe(404);
    });

    it('maps a database error to 503', async () => {
      jobsRepository.findOne.mockRejectedValue(new Error('connection lost'));

      expect(await statusOf(service.acceptByAdmin(userId, jobId))).toBe(503);
    });
  });
});
