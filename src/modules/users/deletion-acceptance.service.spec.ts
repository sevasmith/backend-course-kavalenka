import { HttpException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';

import {
  RbacManageInvariantError,
  RbacPolicyChangeService,
} from '@/modules/rbac/rbac-policy-change.service';
import { UserRole } from '@/modules/rbac/user-role.entity';
import {
  DeletionAcceptanceService,
  generateTombstoneEmail,
} from './deletion-acceptance.service';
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
  };
  let userRolesRepository: { delete: jest.Mock };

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
    };
    userRolesRepository = { delete: step('delete roles') };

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
  });

  it('passes other database errors through (the caller maps them to 503)', async () => {
    const error = new Error('connection lost');
    jobsRepository.insert.mockRejectedValue(error);

    await expect(service.accept(userId, jobId)).rejects.toBe(error);
  });
});
